import {
  type AutoPresetTierV1,
  selectDeterministicRoleRouteV1,
} from "./auto-role-router.js";
import {
  recordScreeningResults,
  reconcileCodingQualifications,
  codingCandidateEligible,
} from "./coding-qualification.js";
import type { ModelQualificationRecordV1 } from "./model-qualification.js";
import {
  classifyNaturalLanguageTaskV1,
  type TaskClassificationResultV1,
} from "./task-classifier.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  DataClassification,
  ModelRequest,
  ModelRequirements,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};
import type { BackgroundCompletion } from "./conversation-memory.js";
import { resolveExternalEngineAccounting } from "./external-engine-accounting.js";
import {
  type AutonomousEvalRunResultV1,
  type OptimizeOrchestrationRolesResultV1,
  applyReadyCodingTrials,
  optimizeAllOrchestrationRoles,
  runBoundedModelEvaluation,
  selectAutonomousEvalCandidates,
} from "./autonomous-model-eval.js";
import {
  type FounderRouteProviderId,
  type RuntimeProviderDefinition,
  isKnownFreeCliModel,
  isLocalCliProviderId,
  localCliDefaultModelFor,
  localCliModelSpecFor,
  resolveRuntimeProvider,
} from "./local-cli-providers.js";
import {
  type AutoRouteDecisionV1,
  type AutoRouteOverrideV1,
  type AutoRoutingModeV1,
  type AvailableModelV1,
  type CampaignPinnedRoutesInputV1,
  type ModelQualityTier,
  type RouteCandidateV1,
  type RouteTableV1,
  type RoutingPresetV1,
  TASK_KINDS,
  TASK_KIND_LABELS,
  type TaskKindV1,
  CURRENT_AUTO_EVIDENCE_REGIME,
  buildAutoRouteDecision,
  candidateQuotaPressure,
  inferModelTier,
  isLoadedLocalCandidate,
  orderCandidates,
  parseModelParameterBillions,
  parseRouteTable,
  resolveCampaignPinnedRoute,
  selectLocalExplorationCandidate,
  isAutoRoute,
  lastResortModelsLast,
} from "./model-routes.js";
import { NO_AI_CONNECTED_MESSAGE } from "./chat-errors.js";
import {
  filterGoogleWorkspaceCompliantProviders,
  isOpenRouterFreeModelSlug,
} from "./google-workspace-isolation.js";
import { PrivateVaultLockedError } from "./private-vault.js";
import {
  classifyUserPrompt,
  describePromptClassificationReason,
} from "./prompt-classification.js";
import type { FounderProviderId } from "./provider-profiles.js";
import { conversationWantsComputerControl } from "./computer-intent.js";
import {
  analyzeConversationTurnIntent,
  type ToolProfileModelTierV1,
  type ToolProfileRecentMessageV1,
} from "./tool-profiles.js";
import {
  RollingSpendCapExceededError,
  type RunUsageV1,
  type SpendProvenanceV1,
} from "./usage-log.js";
import type {
  WorkspaceFileManifestEntryV1,
  WorkspaceImageAttachmentV1,
} from "./workspace-file-runtime.js";
import {
  type DecodedFounderRouteChoiceV1,
  decodeFounderRouteChoiceV1,
  decodeRetryRouteChoiceV1,
  decodeScheduledRouteChoiceV1,
  formatDefaultAutoLabel,
  highestDataClassification,
  isRecord,
} from "./founder-runtime-helpers.js";

export {
  type DecodedFounderRouteChoiceV1,
  decodeFounderRouteChoiceV1,
  decodeRetryRouteChoiceV1,
  decodeScheduledRouteChoiceV1,
  formatDefaultAutoLabel,
};
import {
  rtLoadActiveProjectInstructions,
  rtLoadMemoryAllowedLowerTrustProviders,
  rtRecordTurnLowerTrustMemoryHint,
} from "./founder-runtime-memory.js";
import { matchExternalPriorForModel } from "./external-routing-priors.js";
import {
  rtCatalogueStore,
  rtConfiguredProviders,
  rtExternalPriorsStore,
  rtLoadProvidersForRun,
  rtProbeLoadedOllamaModels,
  rtReadProviderCredential,
} from "./founder-runtime-providers.js";
import {
  applyTwoLaneAutoRouting,
  backgroundErrorName,
  classifyTurnTaskKind,
  inferCloudProviderIdFromModel,
  demoteFailedProviders,
  isHeavyAutoLane,
  isLowerTrustCloudModelOrProvider,
  orderBackgroundRouteCandidates,
  preferConversationRoute,
} from "./founder-runtime-routing-helpers.js";
import type {
  FounderChatInput,
  FounderChatPreflightResultV1,
  FounderChatPrivacyModeV1,
  FounderMonthlySpendAlertState,
  FounderOrchestrationRoutesStateV1,
  FounderRuntimeContext,
} from "./founder-runtime-types.js";
import { rtResolvedModelDisplayLabel } from "./founder-runtime-workspaces.js";
import type { FounderDesktopRuntime } from "./founder-runtime.js";
import {
  detectLocalHardwareProfile,
  dropOversizedLocalCandidates,
  estimateLocalContextBudgetV1,
  isLocalModelEligibleForComplexCodingV1,
} from "./local-model-budget.js";

/** Prompts that will read the open code folder. */
const CODE_WORKSPACE_PROMPT_RE =
  /\b(?:repo|repository|codebase|code|files?|folder|project|bugs?|tests?|build|function|class|module|branch|commit|diff|refactor|implement)\b/iu;

function isLocalOnlyPresetActive(ctx: FounderRuntimeContext): boolean {
  return ctx.state.founderState?.loadRoutingPreset?.() === "local_only";
}

/** Whether some configured route can take this data with these capabilities. */
export async function rtRouteExists(
  ctx: FounderRuntimeContext,
  chat: FounderChatInput,
  classification: DataClassification,
  capabilities: Pick<
    ModelRequirements,
    "jsonSchema" | "toolCalling" | "vision"
  >,
): Promise<boolean> {
  try {
    const activePreset = ctx.state.founderState?.loadRoutingPreset?.();
    const decoded = decodeFounderRouteChoiceV1(chat.routeId ?? "auto", {
      effectivePreset: activePreset,
      label: "Chat provider route",
      ...(chat.modelId !== undefined ? { modelId: chat.modelId } : {}),
    });
    const localOnly =
      activePreset === "local_only" || decoded.kind === "auto_local";
    const normalizedRouteId =
      decoded.kind === "provider"
        ? (decoded.providerId as FounderRouteProviderId)
        : "auto";
    await rtResolveProvider(
      ctx,
      normalizedRouteId,
      {
        dataClassifications: [classification],
        effectiveDataClassification: classification,
        ...(localOnly ? { localOnly: true } : {}),
        minContextTokens: 1,
        ...capabilities,
      },
      chat.modelId,
    );
    return true;
  } catch {
    return false;
  }
}

/** Prompt budget from the selected model's window across direct, CLI, and OpenRouter routes. */
export async function rtContextBudget(
  ctx: FounderRuntimeContext,
  chat: FounderChatInput,
  toolCalling: boolean,
  options?: { readonly isLocalModel?: boolean },
): Promise<number> {
  const activePreset = ctx.state.founderState?.loadRoutingPreset?.();
  const decoded = decodeFounderRouteChoiceV1(chat.routeId ?? "auto", {
    effectivePreset: activePreset,
    label: "Chat provider route",
    ...(chat.modelId !== undefined ? { modelId: chat.modelId } : {}),
  });
  const normalizedRouteId =
    decoded.kind === "provider"
      ? (decoded.providerId as FounderRouteProviderId)
      : "auto";
  const targetingLocal =
    decoded.kind === "auto_local" ||
    activePreset === "local_only" ||
    normalizedRouteId === "ollama" ||
    options?.isLocalModel === true;
  const windowTokens = await rtResolveModelContextTokens(
    ctx,
    normalizedRouteId,
    chat.modelId,
    { ...options, ...(targetingLocal ? { isLocalModel: true } : {}) },
  );
  const baseBudget = ctx.state.contextEngine.contextBudgetForWindow(
    windowTokens,
    {
      prefixCachedCloud:
        !targetingLocal &&
        toolCalling &&
        windowTokens !== undefined &&
        windowTokens >= 512_000,
      toolCalling,
    },
  );
  if (!targetingLocal) {
    return baseBudget;
  }
  const safeLocalWindow = rtResolveSafeLocalWindowTokens(
    ctx,
    chat.modelId,
    windowTokens,
  );
  // Reserve headroom for system framing + tool schemas so pre-assembly
  // trimming fits comfortably inside the clamped Ollama context window.
  const localPromptHeadroom = Math.max(
    512,
    Math.floor(safeLocalWindow * (toolCalling ? 0.55 : 0.75)),
  );
  return Math.min(baseBudget, localPromptHeadroom);
}

function safeParseModelParameterBillions(
  ctx: FounderRuntimeContext,
  modelId: string,
): number | undefined {
  return typeof ctx.state.parseModelParameterBillions === "function"
    ? ctx.state.parseModelParameterBillions(modelId)
    : parseModelParameterBillions(modelId);
}

/** Computes the live safe local context window from host RAM pressure and model size. */
export function rtResolveSafeLocalWindowTokens(
  ctx: FounderRuntimeContext,
  modelId?: string,
  requestedTokens?: number,
): number {
  const resourceSnapshot = ctx.state.localResources.getSnapshot();
  const modelParameterBillions = modelId
    ? safeParseModelParameterBillions(ctx, modelId)
    : undefined;
  const requestedContextTokens =
    requestedTokens !== undefined && Number.isFinite(requestedTokens)
      ? Math.min(requestedTokens, resourceSnapshot.recommendedContextTokens)
      : resourceSnapshot.recommendedContextTokens;
  const safeModelContextTokens = ctx.state.resolveSafeLocalContextTokens({
    memoryPressure: resourceSnapshot.pressureLevel,
    ...(modelParameterBillions !== undefined ? { modelParameterBillions } : {}),
    requestedContextTokens,
    totalMemoryGb: Math.max(1, resourceSnapshot.totalMemoryMb / 1024),
  });
  const baseHardware = detectLocalHardwareProfile();
  const modelSizeBytes = modelId
    ? ctx.state.ollamaModelSizes?.get(modelId)
    : undefined;
  const hardwareContextCap = estimateLocalContextBudgetV1({
    ...(modelSizeBytes !== undefined ? { modelSizeBytes } : {}),
    ...(modelParameterBillions !== undefined
      ? { parameterBillions: modelParameterBillions }
      : {}),
    profile: {
      ...baseHardware,
      competingHeavyProcessCount: resourceSnapshot.activeHeavyBuilds.length,
      freeMemoryBytes: Math.max(
        0,
        Math.round(resourceSnapshot.freeMemoryMb * 1024 * 1024),
      ),
    },
  });
  return Math.min(
    resourceSnapshot.recommendedContextTokens,
    safeModelContextTokens,
    hardwareContextCap,
  );
}

export async function rtResolveModelContextTokens(
  ctx: FounderRuntimeContext,
  routeId: "auto" | FounderRouteProviderId | undefined,
  modelId: string | undefined,
  options?: { readonly isLocalModel?: boolean },
): Promise<number | undefined> {
  if (routeId === "ollama" || options?.isLocalModel === true) {
    return rtResolveSafeLocalWindowTokens(ctx, modelId);
  }
  if (routeId && isLocalCliProviderId(routeId)) {
    if (modelId) {
      return localCliModelSpecFor(routeId, modelId)?.contextTokens ?? 128_000;
    }
    const defaultModel =
      ctx.state.founderState.loadLocalCliDefaultModels()[routeId];
    if (defaultModel) {
      return (
        localCliModelSpecFor(routeId, defaultModel)?.contextTokens ?? 128_000
      );
    }
    return (
      localCliModelSpecFor(routeId, localCliDefaultModelFor(routeId))
        ?.contextTokens ?? 128_000
    );
  }
  if (modelId) {
    const fromOpenRouter = await rtCatalogueStore(ctx)
      .contextTokens(modelId)
      .catch(() => undefined);
    if (fromOpenRouter) return fromOpenRouter;
  }
  const fabric = await import("@teyrin/model-fabric");
  if (routeId && !isAutoRoute(routeId)) {
    if (modelId) {
      const direct = fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
        (entry) => entry.provider === routeId && entry.model === modelId,
      );
      if (direct?.contextTokens) return direct.contextTokens;
    }
    const configured = await rtConfiguredProviders(ctx).catch(() => []);
    const providerDef = configured.find((entry) => entry.id === routeId);
    const effectiveModel =
      modelId ?? providerDef?.policy.endpointProfile.permittedModels[0];
    if (effectiveModel) {
      const reviewed =
        fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
          (entry) =>
            entry.provider === routeId && entry.model === effectiveModel,
        ) ??
        fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
          (entry) => entry.model === effectiveModel,
        );
      if (reviewed?.contextTokens) return reviewed.contextTokens;
    }
    if (providerDef?.policy.limits.maxPromptTokens) {
      return providerDef.policy.limits.maxPromptTokens;
    }
  } else if (modelId) {
    const reviewed = fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
      (entry) => entry.model === modelId,
    );
    if (reviewed?.contextTokens) return reviewed.contextTokens;
  } else {
    // Cloud Auto mode resolves the exact model per round; avoid falling back
    // to the tiny unknown-window default (which prunes Round 1 reads on Round 2).
    const configured = await rtConfiguredProviders(ctx).catch(() => []);
    const cloudWindows = configured
      .filter((entry) => entry.id !== "ollama")
      .map((entry) => {
        const defaultModel = entry.policy.endpointProfile.permittedModels[0];
        const reviewed = defaultModel
          ? fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
              (item) =>
                (item.provider === entry.id && item.model === defaultModel) ||
                item.model === defaultModel,
            )
          : undefined;
        return (
          reviewed?.contextTokens ??
          entry.policy.limits.maxPromptTokens ??
          128_000
        );
      })
      .filter((n) => Number.isFinite(n) && n > 0);
    if (cloudWindows.length > 0) {
      return Math.min(200_000, Math.max(128_000, Math.min(...cloudWindows)));
    }
  }
  return undefined;
}

/** A screenshot costs roughly this many prompt tokens on vision models. */
const BACKGROUND_IMAGE_TOKEN_ESTIMATE = 1_600;

export async function completeInBackground(
  ctx: FounderRuntimeContext,
  input: Parameters<BackgroundCompletion>[0],
): ReturnType<BackgroundCompletion> {
  if (input.signal?.aborted) return undefined;

  const requirements = {
    dataClassifications: [input.classification],
    effectiveDataClassification: input.classification,
    minContextTokens:
      ctx.state.contextEngine.estimateTokens(input.system + input.user) +
      (input.images?.length ?? 0) * BACKGROUND_IMAGE_TOKEN_ESTIMATE,
  } satisfies ModelRequirements;
  const needsVision = Boolean(input.images && input.images.length > 0);
  // Routes are filtered for vision below with rtSupportsVisionFor, which also
  // asks local Ollama models; the request itself still says it needs vision.
  const requestRequirements: ModelRequirements = needsVision
    ? { ...requirements, vision: true }
    : requirements;

  const hardLocalOnly =
    input.localOnly === true || isLocalOnlyPresetActive(ctx);
  const planEligible =
    (input.purpose === "memory"
      ? ctx.state.founderState.loadAutomaticMemoryPreference() === "on"
      : input.ownPlan === true) &&
    !hardLocalOnly &&
    !input.googleWorkspaceIsolated &&
    !needsVision &&
    (input.classification === "public" || input.classification === "internal");
  // Background memory/checkpoint work stays on API-key or local Ollama routes
  // so it never silently spawns subscription CLI subprocesses or uses manual-only routes,
  // EXCEPT signed-in claude-cli (small/Haiku) and codex-cli (small/mini) for
  // non-private, non-Google-isolated memory extraction when automatic memory is on,
  // and for a specialist the owner is asking or has allowed to use their plan.
  const allConfigured = await rtConfiguredProviders(ctx);
  const baseConfigured = allConfigured.filter(
    (definition) =>
      !isLocalCliProviderId(definition.id) &&
      definition.manualOnly !== true &&
      (!hardLocalOnly ||
        definition.policy.endpointProfile.dataHandling.local === true),
  );
  // When Google Workspace data is involved, enforce Limited Use isolation:
  // only Ollama, Teyrin hosted, OpenRouter (forced ZDR, non-free), Anthropic, or OpenAI.
  const configured = input.googleWorkspaceIsolated
    ? filterGoogleWorkspaceCompliantProviders(baseConfigured)
    : baseConfigured;
  const planFallbackDefinitions = planEligible
    ? allConfigured.filter(
        (definition) =>
          (definition.id === "codex-cli" ||
            (definition.id === "claude-cli" && input.whileAway !== true)) &&
          definition.manualOnly !== true,
      )
    : [];
  if (configured.length === 0 && planFallbackDefinitions.length === 0) {
    return undefined;
  }

  const rawAvailable = await rtAvailableModels(ctx, configured);
  const available = input.googleWorkspaceIsolated
    ? rawAvailable.filter(
        (model) =>
          !(
            model.providerId === "openrouter" &&
            isOpenRouterFreeModelSlug(model.model)
          ),
      )
    : rawAvailable;
  const routeTable = parseRouteTable(ctx.state.founderState.loadRouteTable());
  // The owner's Background assistant role wins when it is an eligible route;
  // otherwise the cheapest safe background route is used.
  const backgroundRole =
    ctx.state.founderState.loadOrchestrationRoutes().background;
  const roleCandidate = backgroundRole
    ? available.find(
        (model) =>
          model.providerId === backgroundRole.providerId &&
          model.model === backgroundRole.model,
      )
    : undefined;
  // Screenshots go to the owner's Auto choice for images (route table
  // "Images", then Auto's ranking of models that read images), never to a
  // free OpenRouter variant, whose providers may keep or train on prompts.
  const visionCandidates = needsVision
    ? orderCandidates(
        "vision",
        available.filter(
          (model) =>
            (model.supportsImageInput === true || model.isLocal === true) &&
            !isOpenRouterFreeModelSlug(model.model),
        ),
        routeTable,
        [],
        {
          currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
          mode: ctx.runtime.getAutoRoutingMode(),
        },
      )
    : undefined;
  const backgroundOrder = orderBackgroundRouteCandidates(
    available,
    configured,
    routeTable,
    { preferFastCloud: input.preferFastCloud === true },
  );
  const preferRoleCandidate =
    roleCandidate &&
    !(input.preferFastCloud === true && roleCandidate.providerId === "ollama");
  const orderedCandidates = visionCandidates
    ? visionCandidates
    : preferRoleCandidate
      ? [
          roleCandidate,
          ...backgroundOrder.filter(
            (model) =>
              model.providerId !== roleCandidate.providerId ||
              model.model !== roleCandidate.model,
          ),
        ]
      : backgroundOrder;

  // Among local models, use the one that is already loaded, listed or not:
  // swapping models for a side question would make the person's own reply wait
  // for both loads.
  const loadedLocal = ctx.state.localResources.getSnapshot().loadedModel;
  const firstLocal = orderedCandidates.findIndex(
    ({ providerId }) => providerId === "ollama",
  );
  const sideCandidates =
    needsVision ||
    firstLocal < 0 ||
    roleCandidate?.providerId === "ollama" ||
    loadedLocal?.providerId !== "ollama"
      ? orderedCandidates
      : [
          ...orderedCandidates.slice(0, firstLocal),
          orderedCandidates.find(
            ({ model, providerId }) =>
              providerId === "ollama" && model === loadedLocal.modelId,
          ) ?? { model: loadedLocal.modelId, providerId: "ollama" as const },
          ...orderedCandidates
            .slice(firstLocal)
            .filter(
              ({ model, providerId }) =>
                providerId !== "ollama" || model !== loadedLocal.modelId,
            ),
        ];

  let definition: RuntimeProviderDefinition | undefined;
  for (const candidate of sideCandidates) {
    if (
      candidate.contextTokens !== undefined &&
      candidate.contextTokens < requirements.minContextTokens
    ) {
      continue;
    }
    try {
      definition = await rtResolveProvider(
        ctx,
        candidate.providerId as FounderRouteProviderId,
        requirements,
        candidate.model,
        configured,
        { strictFreshCatalogue: true },
      );
      if (
        needsVision &&
        !(await rtSupportsVisionFor(ctx, definition, candidate.model))
      ) {
        definition = undefined;
        continue;
      }
      break;
    } catch {
      // Ineligible for this classification or configuration; try the next cheapest route.
    }
  }
  if (!definition && configured.length > 0) {
    if (hardLocalOnly) return undefined;
    try {
      definition = await rtResolveProvider(
        ctx,
        "auto",
        requirements,
        undefined,
        configured,
      );
    } catch {
      if (planFallbackDefinitions.length === 0) {
        return undefined;
      }
    }
  }

  let usePlanAdapter = false;
  if (!definition && planFallbackDefinitions.length > 0) {
    const cliDef =
      planFallbackDefinitions.find((d) => d.id === "claude-cli") ??
      planFallbackDefinitions[0];
    if (cliDef) {
      // Memory needs a quick reader; a specialist's answer is read by a person.
      const planModel =
        cliDef.id === "claude-cli"
          ? input.ownPlan
            ? "sonnet"
            : "haiku"
          : input.ownPlan
            ? "gpt-6.1-terra"
            : "gpt-6-luna";
      const patchedPolicy = {
        ...cliDef.policy,
        endpointProfile: {
          ...cliDef.policy.endpointProfile,
          permittedModels: [planModel],
        },
      };
      definition = { ...cliDef, policy: patchedPolicy };
      usePlanAdapter = true;
    }
  }
  if (!definition) return undefined;

  const model = definition.policy.endpointProfile.permittedModels[0];
  if (!model) return undefined;
  if (needsVision && !(await rtSupportsVisionFor(ctx, definition, model))) {
    return undefined;
  }

  const apiKey = usePlanAdapter
    ? "local-cli"
    : definition.requiresCredential
      ? await rtReadProviderCredential(
          ctx,
          definition.id as Exclude<FounderProviderId, "ollama">,
          definition.configurationDigest,
        )
      : "ollama-local";
  const adapter = usePlanAdapter
    ? ctx.state.createLocalCliAdapter({
        allowNativeWebSearch: () => false,
        policy: definition.policy,
        providerId: definition.id as "claude-cli" | "codex-cli",
      })
    : ctx.state.createBoundedProviderAdapter({
        policy: definition.policy,
      });
  const id = `background_${randomUUID()}`;
  const { getProviderReportedCostUsd, usageCostUsd } =
    await import("@teyrin/model-fabric");
  const price = await rtPriceFor(ctx, definition, model);
  const estimatedPromptTokens = Math.max(
    1,
    Math.ceil((input.system.length + input.user.length) / 4) +
      (input.images?.length ?? 0) * BACKGROUND_IMAGE_TOKEN_ESTIMATE,
  );
  let rollingReservation:
    | {
        readonly knownFree: boolean;
        readonly maxCompletionTokens: number;
        readonly release: () => void;
      }
    | undefined;
  try {
    rollingReservation = rtReserveRollingSpendForProviderCall(ctx, {
      estimatedPromptTokens,
      isLocal: definition.policy.endpointProfile.dataHandling.local === true,
      minCompletionTokens: 32,
      modelId: model,
      price,
      providerId: definition.id,
      requestedMaxCompletionTokens: input.maxCompletionTokens,
      reservationId: id,
    });
  } catch (error) {
    if (error instanceof RollingSpendCapExceededError) {
      return undefined;
    }
    throw error;
  }
  let text = "";
  let completedModel = model;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheCreationTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let totalCostUsd: number | undefined = price ? 0 : undefined;
  let providerReportedRounds = 0;
  let tokenEstimatedRounds = 0;
  let unknownCostRounds = 0;
  let failed = false;

  try {
    for await (const event of adapter.stream(
      {
        // MODEL_CONTRACT_VERSION; contracts is an ES module and main is not.
        contractVersion: "2026-08-30",
        id,
        messages: [
          {
            content: [{ text: input.system, type: "text" }],
            id: `${id}_policy`,
            role: "system",
            sourceTrust: "system",
          },
          {
            content: [
              { text: input.user, type: "text" },
              ...(input.images ?? []),
            ],
            id: `${id}_input`,
            role: "user",
            sourceTrust: "external",
          },
        ],
        model,
        requirements: requestRequirements,
        role: "extractor",
        taskId: `task_${id}`,
      },
      { apiKey },
      {
        maxCompletionTokens: rollingReservation.maxCompletionTokens,
        maxWallClockMs: 90_000,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    )) {
      if (event.type === "response.delta" && event.delta.type === "text") {
        text += event.delta.text;
      } else if (event.type === "response.completed") {
        completedModel = event.model || model;
        promptTokens += event.usage.promptTokens;
        completionTokens += event.usage.completionTokens;
        if (event.usage.cacheCreationTokens !== undefined) {
          cacheCreationTokens =
            (cacheCreationTokens ?? 0) + event.usage.cacheCreationTokens;
        }
        if (event.usage.cacheReadTokens !== undefined) {
          cacheReadTokens =
            (cacheReadTokens ?? 0) + event.usage.cacheReadTokens;
        }
        const reportedCost = getProviderReportedCostUsd(event);
        if (reportedCost !== undefined) {
          providerReportedRounds += 1;
          totalCostUsd = (totalCostUsd ?? 0) + reportedCost;
        } else if (price) {
          tokenEstimatedRounds += 1;
          totalCostUsd = (totalCostUsd ?? 0) + usageCostUsd(event.usage, price);
        } else {
          unknownCostRounds += 1;
        }
        if (!text) {
          for (const block of event.content) {
            if (block.type === "text") text += block.text;
          }
        }
      } else if (event.type === "response.failed") {
        failed = true;
        break;
      }
    }
  } finally {
    if (promptTokens + completionTokens > 0) {
      try {
        ctx.state.usageLog.recordRound({
          attemptStatus: failed ? "failed" : "completed",
          ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
          ...(cacheReadTokens !== undefined
            ? { cachedTokens: cacheReadTokens }
            : {}),
          costClass:
            unknownCostRounds > 0 && totalCostUsd === undefined
              ? "unpriced"
              : providerReportedRounds > 0 && tokenEstimatedRounds === 0
                ? "provider_reported"
                : totalCostUsd !== undefined
                  ? "token_estimated"
                  : "unpriced",
          estimatedCostUsd:
            providerReportedRounds === 0 ? (totalCostUsd ?? 0) : 0,
          inputTokens: promptTokens,
          knownCostUsd: providerReportedRounds > 0 ? (totalCostUsd ?? 0) : 0,
          model: completedModel,
          outputTokens: completionTokens,
          provider: definition.displayName,
          roundId: `${id}_bg`,
          runId: input.parentRunId ?? id,
        });
      } catch (error) {
        console.warn(
          `[usage] background usage not recorded (${backgroundErrorName(error)})`,
        );
      }
    }
    rollingReservation?.release();
  }
  if (failed) return undefined;
  return text.trim() ? { model: completedModel, text } : undefined;
}

export async function runBoundedVerificationProbe(
  ctx: FounderRuntimeContext,
  input: {
    readonly maxCompletionTokens: number;
    readonly maxExposureUsd?: number;
    readonly model: string;
    readonly providerId: string;
    readonly system: string;
    readonly timeoutMs?: number;
    readonly user: string;
  },
): Promise<{
  readonly actualModel: string;
  readonly completionTokens: number;
  readonly costUsd?: number;
  readonly finishReason?: string;
  readonly latencyMs: number;
  readonly modelRevision?: string;
  readonly promptTokens: number;
  readonly providerFailure?: {
    readonly kind: "provider_error" | "quota_or_rate_limit";
    readonly message: string;
    readonly retryable?: boolean;
  };
  readonly spendProvenance: SpendProvenanceV1;
  readonly text: string;
  readonly thinkingChars: number;
}> {
  const startedAt = Date.now();
  const hardLocalOnly = isLocalOnlyPresetActive(ctx);
  const configured = await rtConfiguredProviders(ctx);
  const requirements: ModelRequirements = {
    dataClassifications: ["internal"],
    effectiveDataClassification: "internal",
    ...(hardLocalOnly ? { localOnly: true } : {}),
    minContextTokens: 1_024,
  };
  const definition = await rtResolveProvider(
    ctx,
    input.providerId as FounderRouteProviderId,
    requirements,
    input.model,
    configured,
    { strictFreshCatalogue: true },
  );
  const apiKey = definition.requiresCredential
    ? await rtReadProviderCredential(
        ctx,
        definition.id as Exclude<FounderProviderId, "ollama">,
        definition.configurationDigest,
      )
    : "ollama-local";
  const adapter = ctx.state.createBoundedProviderAdapter({
    policy: definition.policy,
  });
  const id = `eval_${randomUUID()}`;
  const { getProviderReportedCostUsd, usageCostUsd } =
    await import("@teyrin/model-fabric");
  const price = await rtPriceFor(ctx, definition, input.model);
  const estimatedPromptTokens = Math.max(
    1,
    Math.ceil((input.system.length + input.user.length) / 4),
  );
  const rollingReservation = rtReserveRollingSpendForProviderCall(ctx, {
    estimatedPromptTokens,
    isLocal: definition.policy.endpointProfile.dataHandling.local === true,
    ...(input.maxExposureUsd !== undefined
      ? { maxExposureUsd: input.maxExposureUsd }
      : {}),
    minCompletionTokens: 32,
    modelId: input.model,
    price,
    providerId: definition.id,
    requestedMaxCompletionTokens: input.maxCompletionTokens,
    reservationId: id,
  });
  let text = "";
  let thinkingChars = 0;
  let finishReason: string | undefined;
  let providerFailure:
    | {
        readonly kind: "provider_error" | "quota_or_rate_limit";
        readonly message: string;
        readonly retryable?: boolean;
      }
    | undefined;
  let completedModel = input.model;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalCostUsd: number | undefined = price ? 0 : undefined;
  let providerReportedRounds = 0;
  let tokenEstimatedRounds = 0;
  let unknownCostRounds = 0;
  try {
    for await (const event of adapter.stream(
      {
        contractVersion: "2026-08-30",
        id,
        messages: [
          {
            content: [{ text: input.system, type: "text" }],
            id: `${id}_sys`,
            role: "system",
            sourceTrust: "system",
          },
          {
            content: [{ text: input.user, type: "text" }],
            id: `${id}_usr`,
            role: "user",
            sourceTrust: "external",
          },
        ],
        model: input.model,
        requirements,
        role: "verifier",
        taskId: `task_${id}`,
      },
      { apiKey },
      {
        maxCompletionTokens: rollingReservation.maxCompletionTokens,
        maxWallClockMs: input.timeoutMs ?? 25_000,
      },
    )) {
      if (event.type === "response.delta" && event.delta.type === "text") {
        text += event.delta.text;
      } else if (event.type === "thinking_delta") {
        thinkingChars += event.delta.length;
      } else if (event.type === "response.completed") {
        completedModel = event.model || input.model;
        finishReason = event.finishReason;
        promptTokens += event.usage.promptTokens;
        completionTokens += event.usage.completionTokens;
        const reportedCost = getProviderReportedCostUsd(event);
        if (reportedCost !== undefined) {
          providerReportedRounds += 1;
          totalCostUsd = (totalCostUsd ?? 0) + reportedCost;
        } else if (price) {
          tokenEstimatedRounds += 1;
          totalCostUsd = (totalCostUsd ?? 0) + usageCostUsd(event.usage, price);
        } else {
          unknownCostRounds += 1;
        }
        if (!text) {
          for (const block of event.content) {
            if (block.type === "text") text += block.text;
          }
        }
        if (thinkingChars === 0) {
          for (const block of event.content) {
            if (block.type === "thinking") {
              thinkingChars += block.thinking.length;
            }
          }
        }
      } else if (event.type === "response.failed") {
        const message = event.error.message || "Provider probe failed.";
        const isQuota =
          event.error.code === "rate_limited" ||
          /429|quota|rate[\s_-]*limit|insufficient[_\s-]*quota/iu.test(message);
        providerFailure = {
          kind: isQuota ? "quota_or_rate_limit" : "provider_error",
          message: message.slice(0, 300),
          retryable: event.error.retryable,
        };
        break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isQuota =
      /429|quota|rate[\s_-]*limit|insufficient[_\s-]*quota/iu.test(message);
    providerFailure = {
      kind: isQuota ? "quota_or_rate_limit" : "provider_error",
      message: message.slice(0, 300),
      retryable: isQuota,
    };
  } finally {
    if (promptTokens + completionTokens > 0) {
      try {
        ctx.state.usageLog.recordRound({
          attemptStatus: "completed",
          costClass:
            unknownCostRounds > 0 && totalCostUsd === undefined
              ? "unpriced"
              : providerReportedRounds > 0 && tokenEstimatedRounds === 0
                ? "provider_reported"
                : totalCostUsd !== undefined
                  ? "token_estimated"
                  : "unpriced",
          estimatedCostUsd:
            providerReportedRounds === 0 ? (totalCostUsd ?? 0) : 0,
          inputTokens: promptTokens,
          knownCostUsd: providerReportedRounds > 0 ? (totalCostUsd ?? 0) : 0,
          model: completedModel,
          outputTokens: completionTokens,
          provider: definition.displayName,
          roundId: `${id}_probe`,
          runId: id,
        });
      } catch {
        // Non-fatal in verification probes.
      }
    }
    rollingReservation.release();
  }
  const spendProvenance: SpendProvenanceV1 =
    unknownCostRounds > 0 || totalCostUsd === undefined
      ? "unknown_reserved"
      : providerReportedRounds > 0 && tokenEstimatedRounds === 0
        ? "provider_reported"
        : "token_estimated";
  const { parseModelsDevRevision } = await import("@teyrin/model-fabric");
  const revisionInfo = parseModelsDevRevision(completedModel);
  return {
    actualModel: completedModel,
    completionTokens,
    ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
    ...(finishReason ? { finishReason } : {}),
    latencyMs: Math.max(1, Date.now() - startedAt),
    ...(revisionInfo.revision ? { modelRevision: revisionInfo.revision } : {}),
    promptTokens,
    ...(providerFailure ? { providerFailure } : {}),
    spendProvenance,
    text,
    thinkingChars,
  };
}

function persistRouteCooldowns(ctx: FounderRuntimeContext): void {
  try {
    const now = ctx.state.now();
    const active: Record<string, number> = {};
    for (const [key, expiresAt] of ctx.state.routeCooldowns.entries()) {
      if (expiresAt > now) {
        active[key] = expiresAt;
      }
    }
    ctx.state.founderState.saveProviderCooldowns?.(active, now);
  } catch {
    // Cooldown persistence must never interrupt routing.
  }
}

export function rtActiveCooldownKeys(
  ctx: FounderRuntimeContext,
): ReadonlySet<string> {
  const now = ctx.state.now();
  const active = new Set<string>();
  let expiredAny = false;
  for (const [key, expiresAt] of ctx.state.routeCooldowns.entries()) {
    if (expiresAt <= now) {
      ctx.state.routeCooldowns.delete(key);
      expiredAny = true;
    } else {
      active.add(key);
    }
  }
  if (expiredAny) {
    persistRouteCooldowns(ctx);
  }
  return active;
}

export function rtRecordRouteFailure(
  ctx: FounderRuntimeContext,
  providerId: string,
  model: string,
  error: unknown,
  signal?: AbortSignal,
): { readonly isProviderWide: boolean; readonly isRateLimited: boolean } {
  if (signal?.aborted) {
    return { isProviderWide: false, isRateLimited: false };
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (
    name === "AbortError" ||
    /\b(?:aborted|cancelled|canceled|stopped by user)\b/iu.test(message)
  ) {
    return { isProviderWide: false, isRateLimited: false };
  }
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  const isBillingOrAuthBlocked =
    status === 401 ||
    status === 402 ||
    status === 403 ||
    /\b(?:401|402|403|insufficient.?balance|available api credit|out of (?:usage )?credits|credits or payment limit|spending limit|billing|unauthori[sz]ed|invalid.?api.?key|blocked this request)\b/iu.test(
      message,
    );
  const isRateLimited =
    status === 402 ||
    status === 429 ||
    /\b(?:402|429|quota|rate.?limit|weekly limit|daily limit|hit (?:your|its) limit|limit reached|usage.?limit|out of (?:usage )?credits|credits or payment limit)\b/iu.test(
      message,
    );
  const isWeeklyLimit = /\bweekly limit\b/iu.test(message);
  const isPlanUnsupported =
    /\b(?:not supported by your current subscription plan|provider model unsupported|model isn['’]?t supported)\b/iu.test(
      message,
    );
  // Hard account/billing/access failures (401/402/403, out of credit, blocked
  // key, weekly limit) bench the provider for 6 hours so Auto does not keep
  // re-hitting a dead account every few minutes. Saving a key, re-enabling, or
  // refreshing the provider in Settings clears the bench immediately.
  const cooldownMs =
    isWeeklyLimit || isBillingOrAuthBlocked
      ? 6 * 60 * 60_000
      : isLocalCliProviderId(providerId) && isPlanUnsupported
        ? 60 * 60_000
        : isLocalCliProviderId(providerId) && isRateLimited
          ? 30 * 60_000
          : isRateLimited
            ? 300_000
            : 180_000;
  const expiresAt = ctx.state.now() + cooldownMs;
  ctx.state.routeCooldowns.set(`${providerId}::${model}`, expiresAt);
  const isAuthFailure =
    status === 401 ||
    /\b(?:not_recognised|subscription_ended|free_pass_expired|unauthori[sz]ed|invalid.?api.?key)\b/iu.test(
      message,
    );
  const isTeyrinPaidAllowanceFailure =
    providerId === "teyrin" && !model.endsWith("-free") && !isAuthFailure;
  const isProviderWide =
    !isTeyrinPaidAllowanceFailure &&
    (isBillingOrAuthBlocked ||
      isRateLimited ||
      (isPlanUnsupported && isLocalCliProviderId(providerId)) ||
      /\b(?:auth|credit|not installed|not found|enoent)\b/iu.test(message));
  if (
    isTeyrinPaidAllowanceFailure &&
    (isBillingOrAuthBlocked || isRateLimited)
  ) {
    // Paid allowance or pacing limit on Teyrin plan: cool down only the paid
    // plan models so Auto can continue seamlessly on the always-free models.
    for (const paidModel of [
      "deepseek-v4.1-flash",
      "glm-5.3",
      "kimi-k3.1-pro",
    ]) {
      ctx.state.routeCooldowns.set(`teyrin::${paidModel}`, expiresAt);
    }
  }
  if (isProviderWide) {
    ctx.state.routeCooldowns.set(providerId, expiresAt);
  }
  persistRouteCooldowns(ctx);
  return { isProviderWide, isRateLimited };
}

export function rtClearProviderCooldown(
  ctx: FounderRuntimeContext,
  providerId: string,
): void {
  const prefix = `${providerId}::`;
  let deletedAny = ctx.state.routeCooldowns.delete(providerId);
  for (const key of [...ctx.state.routeCooldowns.keys()]) {
    if (key.startsWith(prefix)) {
      ctx.state.routeCooldowns.delete(key);
      deletedAny = true;
    }
  }
  if (deletedAny) {
    persistRouteCooldowns(ctx);
  }
}

export function rtClearRouteFailure(
  ctx: FounderRuntimeContext,
  providerId: string,
  model: string,
): void {
  const deletedModel = ctx.state.routeCooldowns.delete(
    `${providerId}::${model}`,
  );
  const deletedProvider = ctx.state.routeCooldowns.delete(providerId);
  if (deletedModel || deletedProvider) {
    persistRouteCooldowns(ctx);
  }
}

const QUOTA_PRESSURE_WINDOW_MS = 60 * 60_000;

/**
 * Computes soft 0..1 quota pressure from recent rate-limit failures recorded in
 * the Personal Model Scorecard so Auto eases off quota-pressured providers
 * before hitting repeated hard 429s.
 */
export function rtComputeQuotaPressure(
  ctx: FounderRuntimeContext,
): ReadonlyMap<string, number> {
  const now = ctx.state.now();
  const pressure = new Map<string, number>();
  const scorecard = ctx.state.modelScorecard.load();
  for (const bucket of scorecard.buckets) {
    const rateLimits = bucket.rateLimitFailures ?? 0;
    if (rateLimits <= 0 || !bucket.lastRateLimitFailureAt) continue;
    const timestamps = bucket.transientFailureTimestamps ?? [
      bucket.lastRateLimitFailureAt,
    ];
    let recentCount = 0;
    let newestAgeMs = Number.POSITIVE_INFINITY;
    for (const ts of timestamps) {
      const parsed = Date.parse(ts);
      if (!Number.isFinite(parsed)) continue;
      const ageMs = Math.max(0, now - parsed);
      if (ageMs < QUOTA_PRESSURE_WINDOW_MS) {
        recentCount += 1;
        if (ageMs < newestAgeMs) newestAgeMs = ageMs;
      }
    }
    if (recentCount === 0 || !Number.isFinite(newestAgeMs)) continue;
    const decay = Math.max(0.25, 1 - newestAgeMs / QUOTA_PRESSURE_WINDOW_MS);
    const factor = Math.min(
      0.95,
      Number((recentCount * 0.35 * decay).toFixed(3)),
    );
    if (factor <= 0) continue;
    const routeKey = `${bucket.providerId}::${bucket.modelId}`;
    pressure.set(routeKey, Math.max(pressure.get(routeKey) ?? 0, factor));
    if (recentCount >= 2) {
      pressure.set(
        bucket.providerId,
        Math.max(pressure.get(bucket.providerId) ?? 0, factor),
      );
    }
  }
  return pressure;
}

/**
 * Orders Auto candidates across all configured routes (API keys, local
 * Ollama, and detected $0 subscription CLIs) using the owner's Auto routing
 * mode, task-to-tier fit, explicit route-table pins, loaded-local-model reuse,
 * quota pressure, and 3-minute failure cooldowns.
 */
export async function rtOrderedAutoCandidates(
  ctx: FounderRuntimeContext,
  taskKind: TaskKindV1,
  configured: readonly RuntimeProviderDefinition[],
  failed: readonly { readonly model: string; readonly providerId: string }[],
  excludedProviderIds?: ReadonlySet<string>,
  laneContext?: {
    readonly approachOverride?: "auto" | "custom";
    readonly autoPresetOverride?: AutoPresetTierV1;
    readonly campaignId?: string;
    readonly campaignPinnedRoutes?: CampaignPinnedRoutesInputV1;
    readonly conversationId?: string;
    readonly dataClassifications?: readonly DataClassification[];
    readonly engineId?: string;
    readonly heavyWorkflow?: boolean;
    readonly explorationKey?: string;
    readonly localOnly?: boolean;
    readonly runId?: string;
    readonly taskClassification?: TaskClassificationResultV1;
  },
): Promise<{
  readonly avoidedQuotaPressure?: boolean;
  readonly candidates: readonly AvailableModelV1[];
  readonly cooldownKeys: ReadonlySet<string>;
  readonly decision: AutoRouteDecisionV1;
  readonly deterministicReason?: string;
  readonly role?: string;
  readonly loadedLocalModels?: ReadonlySet<string>;
  readonly mode: AutoRoutingModeV1;
  readonly preset: RoutingPresetV1;
  readonly reusedLoadedLocalModel?: boolean;
  /** The owner locked this task to one model; substitution is not allowed. */
  readonly locked?: boolean;
  readonly explorationCandidate?: AvailableModelV1;
  readonly evidenceByRoute?: ReadonlyMap<
    string,
    { readonly reliabilityPct: number; readonly samples: number }
  >;
  readonly pinned?: { readonly model: string; readonly providerId: string };
}> {
  const routeTable = parseRouteTable(ctx.state.founderState.loadRouteTable());
  const mode = ctx.runtime.getAutoRoutingMode();
  const preset = ctx.state.founderState.loadRoutingPreset();
  const cooldownKeys = rtActiveCooldownKeys(ctx);
  const targetEngineId =
    laneContext?.engineId?.trim().toLowerCase() || "native";
  // Only same-task, same-engine evidence informs Auto: a strong coder on one
  // engine is not assumed to be strong on another task kind or engine.
  const taskScorecard = ctx.state.modelScorecard
    .summarizeTaskKinds({
      activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      now: new Date(ctx.state.now()),
    })
    .filter(
      (row) => row.taskKind === taskKind && row.engineId === targetEngineId,
    )
    .map((row) => ({
      avgLatencyMs: row.avgLatencyMs,
      ...(row.avgModelLoadLatencyMs > 0
        ? { avgModelLoadLatencyMs: row.avgModelLoadLatencyMs }
        : {}),
      ...(row.costPerVerifiedCompletionUsd !== undefined
        ? { costPerVerifiedCompletionUsd: row.costPerVerifiedCompletionUsd }
        : {}),
      engineId: row.engineId,
      ...(row.evidenceRegime !== undefined
        ? { evidenceRegime: row.evidenceRegime }
        : {}),
      modelId: row.modelId,
      providerId: row.providerId,
      reliabilityPct: row.confidenceAdjustedReliabilityPct,
      ...(row.repairAttempts > 0 ? { repairAttempts: row.repairAttempts } : {}),
      sampleCount: row.sampleCount,
      ...(row.scopeViolations > 0
        ? { scopeViolations: row.scopeViolations }
        : {}),
      ...(row.toolCalls > 0 ? { toolCalls: row.toolCalls } : {}),
      ...(row.toolReliabilityPct !== undefined
        ? { toolReliabilityPct: row.toolReliabilityPct }
        : {}),
    }));
  const evidenceByRoute = new Map<
    string,
    { readonly reliabilityPct: number; readonly samples: number }
  >();
  for (const row of taskScorecard) {
    if (row.sampleCount >= 2) {
      evidenceByRoute.set(`${row.providerId}::${row.modelId}`, {
        reliabilityPct: row.reliabilityPct,
        samples: row.sampleCount,
      });
    }
  }
  const openRouterView = await rtCatalogueStore(ctx)
    .view()
    .catch(() => undefined);
  const staleOpenRouter = Boolean(
    openRouterView && openRouterView.models.length > 0 && !openRouterView.fresh,
  );
  const requiredClassifications = laneContext?.dataClassifications;
  const available = await rtAvailableModels(
    ctx,
    configured.filter(
      (definition) =>
        definition.manualOnly !== true &&
        (!staleOpenRouter || definition.id !== "openrouter"),
    ),
    requiredClassifications && requiredClassifications.length > 0
      ? { requiredClassifications }
      : undefined,
  );
  const hasOllamaConfigured = configured.some(
    (definition) =>
      definition.id === "ollama" && definition.manualOnly !== true,
  );
  const loadedLocalModels = hasOllamaConfigured
    ? await rtProbeLoadedOllamaModels(ctx).catch(() => new Set<string>())
    : undefined;
  const quotaPressure = rtComputeQuotaPressure(ctx);
  const requireLocalOnly =
    preset === "local_only" ||
    laneContext?.localOnly === true ||
    requiredClassifications?.includes("restricted") === true;
  const providerById = new Map(
    configured.map((definition) => [definition.id, definition]),
  );
  const isEligible =
    (requiredClassifications && requiredClassifications.length > 0) ||
    requireLocalOnly
      ? (candidate: AvailableModelV1): boolean => {
          const definition = providerById.get(
            candidate.providerId as FounderRouteProviderId,
          );
          if (!definition) return false;
          if (
            requireLocalOnly &&
            !definition.policy.endpointProfile.dataHandling.local
          ) {
            return false;
          }
          if (
            !requiredClassifications ||
            requiredClassifications.length === 0
          ) {
            return true;
          }
          const accepted =
            definition.policy.endpointProfile.dataHandling
              .acceptedClassifications;
          const allowed = definition.policy.dataPolicy.allowedClassifications;
          return requiredClassifications.every(
            (classification) =>
              allowed.includes(classification) &&
              accepted.includes(classification),
          );
        }
      : undefined;
  if (
    taskKind === "coding" &&
    targetEngineId === "native" &&
    !routeTable[taskKind] &&
    !laneContext?.campaignId &&
    !laneContext?.campaignPinnedRoutes &&
    !requireLocalOnly &&
    failed.length === 0
  ) {
    const candidates = available.filter((model) => {
      const routeKey = `${model.providerId}::${model.model}`;
      return (
        !excludedProviderIds?.has(model.providerId) &&
        !cooldownKeys.has(model.providerId) &&
        !cooldownKeys.has(routeKey) &&
        !quotaPressure.has(model.providerId) &&
        !quotaPressure.has(routeKey) &&
        (!isEligible || isEligible(model))
      );
    });
    const at = new Date(ctx.state.now());
    applyReadyCodingTrials(ctx.state.modelScorecard, candidates, at);
    const policy = ctx.state.founderState.loadRoutingPolicyV2?.();
    if (policy) {
      const records =
        policy.qualificationRecords as unknown as readonly ModelQualificationRecordV1[];
      const next = reconcileCodingQualifications(
        ctx.state.modelScorecard.load(),
        candidates,
        records,
        at,
      );
      if (next !== records)
        ctx.state.founderState.saveRoutingPolicyV2({
          qualificationRecords: next as unknown as readonly Record<
            string,
            unknown
          >[],
        });
    }
  }
  const champions = ctx.state.modelScorecard.getChampions().filter((entry) => {
    if ((entry.engineId?.trim().toLowerCase() || "native") !== targetEngineId) {
      return false;
    }
    if (entry.evidenceRegime !== CURRENT_AUTO_EVIDENCE_REGIME) {
      return false;
    }
    const matchingRow = taskScorecard.find(
      (row) =>
        row.providerId === entry.providerId && row.modelId === entry.modelId,
    );
    return (
      matchingRow === undefined ||
      matchingRow.evidenceRegime === CURRENT_AUTO_EVIDENCE_REGIME
    );
  });
  const championForKindRow = champions.find(
    (entry) => entry.taskKind === taskKind,
  );
  const championForKind: RouteCandidateV1 | undefined = championForKindRow
    ? {
        model: championForKindRow.modelId,
        providerId: championForKindRow.providerId,
      }
    : undefined;
  const hasNonHardBenchedEligibleCloud = available.some(
    (candidate) =>
      candidate.isLocal !== true &&
      candidate.providerId !== "ollama" &&
      !excludedProviderIds?.has(candidate.providerId) &&
      !cooldownKeys.has(candidate.providerId) &&
      (!isEligible || isEligible(candidate)),
  );
  const allowSmallLocalModels =
    requireLocalOnly || !hasNonHardBenchedEligibleCloud;
  const baseOrdered = orderCandidates(taskKind, available, routeTable, failed, {
    ...(allowSmallLocalModels ? { allowSmallLocalModels: true } : {}),
    ...(laneContext?.campaignId !== undefined
      ? { campaignId: laneContext.campaignId }
      : {}),
    ...(laneContext?.campaignPinnedRoutes !== undefined
      ? { campaignPinnedRoutes: laneContext.campaignPinnedRoutes }
      : {}),
    ...(champions.length > 0 ? { champions } : {}),
    cooldownKeys,
    currentEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
    engineId: targetEngineId,
    ...(excludedProviderIds && excludedProviderIds.size > 0
      ? { excludedProviderIds }
      : {}),
    ...(laneContext?.heavyWorkflow === true ? { heavyWorkflow: true } : {}),
    ...(loadedLocalModels && loadedLocalModels.size > 0
      ? { loadedLocalModels }
      : {}),
    ...(requireLocalOnly ? { localOnly: true } : {}),
    mode,
    nowMs: ctx.state.now(),
    preset,
    ...(quotaPressure.size > 0 ? { quotaPressure } : {}),
    scorecard: taskScorecard,
  });
  const activeNativeCliProviders = new Set<string>(
    ctx.state.nativeCliSessionPool
      .listActiveSessions()
      .filter(
        (active) =>
          !laneContext?.conversationId ||
          active.conversationId === laneContext.conversationId,
      )
      .map((active) => active.providerId),
  );
  const persistentCapableCliProviders = new Set<string>(
    configured
      .filter(
        (definition) =>
          isLocalCliProviderId(definition.id) &&
          (activeNativeCliProviders.has(definition.id) ||
            (ctx.state.nativeCliSessionsEnabled &&
              ctx.state.nativeSessionProtocolFor(definition.id) !== undefined)),
      )
      .map((definition) => definition.id),
  );
  const pinned = routeTable[taskKind];
  const zeroRetentionProviderIds = new Set<string>(
    configured
      .filter(
        (definition) =>
          definition.policy.endpointProfile.dataHandling.zeroRetention === true,
      )
      .map((definition) => definition.id),
  );
  const latencyMsByRoute = new Map<string, number>();
  for (const row of taskScorecard) {
    if (row.sampleCount >= 2 && row.avgLatencyMs > 0) {
      latencyMsByRoute.set(
        `${row.providerId}::${row.modelId}`,
        row.avgLatencyMs,
      );
    }
  }
  const laneOrdered =
    preset === "balanced"
      ? applyTwoLaneAutoRouting(baseOrdered, {
          activeNativeCliProviders,
          ...(championForKind ? { championRoute: championForKind } : {}),
          cooldownKeys,
          ...(evidenceByRoute.size > 0 ? { evidenceByRoute } : {}),
          heavyWorkflow: laneContext?.heavyWorkflow === true,
          latencyMsByRoute,
          ...(allowSmallLocalModels ? { localOnly: true } : {}),
          mode,
          persistentCapableCliProviders,
          ...(pinned ? { pinned } : {}),
          taskKind,
          zeroRetentionProviderIds,
        })
      : baseOrdered;
  const sizedRaw = demoteFailedProviders(
    dropOversizedLocalCandidates(laneOrdered, ctx.state.ollamaModelSizes, {
      ...(pinned ? { pinned } : {}),
      ...(isEligible ? { isEligible } : {}),
    }),
    failed,
  );
  // When cloud/CLI coding options exist on quality-focused presets, demote
  // under-spec (<14B or non-tool-calling) local models unless explicitly pinned,
  // local-only, restricted, or on a lowest-cost preset.
  const hasNonLocalCodingCandidate = sizedRaw.some((entry) => !entry.isLocal);
  const sized = (() => {
    if (
      pinned ||
      allowSmallLocalModels ||
      mode === "lowest_cost" ||
      preset === "cheapest_verified" ||
      taskKind !== "coding" ||
      !hasNonLocalCodingCandidate
    ) {
      return sizedRaw;
    }
    const eligible: (typeof sizedRaw)[number][] = [];
    const demoted: (typeof sizedRaw)[number][] = [];
    for (const entry of sizedRaw) {
      if (!entry.isLocal) {
        eligible.push(entry);
        continue;
      }
      const parameterBillions = safeParseModelParameterBillions(
        ctx,
        entry.model,
      );
      if (
        isLocalModelEligibleForComplexCodingV1({
          ...(parameterBillions !== undefined ? { parameterBillions } : {}),
          supportsTools: entry.supportsTools !== false,
        })
      ) {
        eligible.push(entry);
      } else {
        demoted.push(entry);
      }
    }
    return [...eligible, ...demoted];
  })();
  const candidates =
    pinned || preset !== "balanced" || !laneContext?.conversationId
      ? sized
      : preferConversationRoute(
          sized,
          ctx.state.conversationRoutes?.get(laneContext.conversationId),
          isHeavyAutoLane(taskKind, laneContext.heavyWorkflow === true),
          cooldownKeys,
        );
  const explorationCandidate =
    preset === "balanced" &&
    !pinned &&
    !laneContext?.heavyWorkflow &&
    (taskKind === "general" || taskKind === "quick") &&
    failed.length === 0 &&
    !excludedProviderIds?.size &&
    laneContext?.explorationKey
      ? selectLocalExplorationCandidate(
          laneContext.explorationKey,
          candidates,
          taskScorecard,
          cooldownKeys,
        )
      : undefined;
  const finalCandidates = explorationCandidate
    ? [
        explorationCandidate,
        ...candidates.filter((entry) => entry !== explorationCandidate),
      ]
    : candidates;
  const overrides: AutoRouteOverrideV1[] = [];
  const sameCandidate = (
    a: { readonly model: string; readonly providerId: string } | undefined,
    b: { readonly model: string; readonly providerId: string } | undefined,
  ): boolean =>
    Boolean(a && b && a.providerId === b.providerId && a.model === b.model);
  const campaignPin = resolveCampaignPinnedRoute(
    laneContext?.campaignPinnedRoutes,
    laneContext?.campaignId,
    { engineId: targetEngineId, taskKind },
  );
  if (campaignPin && sameCandidate(baseOrdered[0], campaignPin)) {
    overrides.push({
      kind: "campaign_pin",
      reason: "Active campaign stayed pinned to its starting route.",
      to: { model: campaignPin.model, providerId: campaignPin.providerId },
    });
  } else if (pinned && sameCandidate(baseOrdered[0], pinned)) {
    overrides.push({
      kind: "owner_pin",
      reason: pinned.locked
        ? "Owner locked this task to a specific model."
        : "Owner preferred model placed first.",
      to: { model: pinned.model, providerId: pinned.providerId },
    });
  }
  if (laneOrdered[0] && !sameCandidate(laneOrdered[0], baseOrdered[0])) {
    overrides.push({
      ...(baseOrdered[0]
        ? {
            from: {
              model: baseOrdered[0].model,
              providerId: baseOrdered[0].providerId,
            },
          }
        : {}),
      kind: "lane_routing",
      reason:
        "Balanced lane routing reordered candidates for responsiveness and cost.",
      to: {
        model: laneOrdered[0].model,
        providerId: laneOrdered[0].providerId,
      },
    });
  }
  if (sized[0] && !sameCandidate(sized[0], laneOrdered[0])) {
    overrides.push({
      ...(laneOrdered[0]
        ? {
            from: {
              model: laneOrdered[0].model,
              providerId: laneOrdered[0].providerId,
            },
          }
        : {}),
      kind: "cooldown_fallback",
      reason: "Demoted failed or oversized route to a healthy fallback.",
      to: { model: sized[0].model, providerId: sized[0].providerId },
    });
  }
  if (candidates[0] && !sameCandidate(candidates[0], sized[0])) {
    overrides.push({
      ...(sized[0]
        ? { from: { model: sized[0].model, providerId: sized[0].providerId } }
        : {}),
      kind: "conversation_stickiness",
      reason: "Kept the conversation on its existing healthy route.",
      to: { model: candidates[0].model, providerId: candidates[0].providerId },
    });
  }
  if (
    explorationCandidate &&
    !sameCandidate(finalCandidates[0], candidates[0])
  ) {
    overrides.push({
      ...(candidates[0]
        ? {
            from: {
              model: candidates[0].model,
              providerId: candidates[0].providerId,
            },
          }
        : {}),
      kind: "local_exploration",
      reason: "Sampled an unranked local model for learning.",
      to: {
        model: explorationCandidate.model,
        providerId: explorationCandidate.providerId,
      },
    });
  }
  const adaptiveTop = finalCandidates[0];
  let activeCandidates = finalCandidates;
  let shadowRoleLabel: string | undefined;
  let deterministicReason: string | undefined;
  const routingPolicyV2 =
    typeof ctx.state.founderState.loadRoutingPolicyV2 === "function"
      ? ctx.state.founderState.loadRoutingPolicyV2()
      : undefined;
  const usesCoreAutoPreset =
    preset === "balanced" ||
    preset === "cheapest_verified" ||
    preset === "maximum_quality" ||
    preset === "local_only" ||
    preset === "custom" ||
    laneContext?.approachOverride === "custom" ||
    laneContext?.autoPresetOverride !== undefined;
  let deterministicLocked = false;
  if (
    !pinned &&
    !campaignPin &&
    laneContext?.taskClassification &&
    routingPolicyV2
  ) {
    const presetTier: AutoPresetTierV1 =
      preset === "local_only"
        ? "balanced"
        : (laneContext.autoPresetOverride ??
          (preset === "maximum_quality"
            ? "maximum"
            : preset === "cheapest_verified" || preset === "autonomous_value"
              ? "economy"
              : routingPolicyV2.preset));
    const effectiveApproach =
      laneContext.approachOverride ?? routingPolicyV2.approach;
    const eligiblePool = finalCandidates.filter(
      (entry) => !isEligible || isEligible(entry),
    );
    const deterministic = selectDeterministicRoleRouteV1({
      activeEvidenceRegime: CURRENT_AUTO_EVIDENCE_REGIME,
      approach: effectiveApproach,
      availableModels: isEligible ? eligiblePool : finalCandidates,
      classification: laneContext.taskClassification,
      cooldownKeys,
      customFallbacks: routingPolicyV2.customFallbacks,
      customRoles: routingPolicyV2.customRoles,
      ...(requireLocalOnly ? { localOnly: true } : {}),
      manualFallbackAllowed: routingPolicyV2.manualFallbackAllowed,
      ...(routingPolicyV2.manualSelection
        ? { manualSelection: routingPolicyV2.manualSelection }
        : {}),
      preset: presetTier,
      qualificationRecords: (
        routingPolicyV2.qualificationRecords as unknown as readonly ModelQualificationRecordV1[]
      ).filter(
        (record) =>
          !record.evidence?.codingTrialAt ||
          (taskKind === "coding" &&
            targetEngineId === "native" &&
            !requireLocalOnly &&
            !laneContext.campaignId &&
            !laneContext.campaignPinnedRoutes &&
            failed.length === 0 &&
            eligiblePool.some(
              (m) =>
                m.providerId === record.providerId &&
                m.model === record.modelId &&
                codingCandidateEligible(m),
            )),
      ),
    });
    if (isEligible && eligiblePool.length === 0) {
      activeCandidates = [];
      shadowRoleLabel = deterministic.role;
      deterministicReason = deterministic.reason;
    } else if (
      effectiveApproach === "manual" &&
      routingPolicyV2.manualSelection
    ) {
      if (deterministic.locked) {
        activeCandidates = [...deterministic.candidateOrder];
        deterministicLocked = true;
        shadowRoleLabel = deterministic.role;
        deterministicReason = deterministic.reason;
      } else if (deterministic.candidateOrder.length > 0) {
        const restPool = (isEligible ? eligiblePool : finalCandidates).filter(
          (entry) => !requireLocalOnly || entry.isLocal === true,
        );
        const rest = restPool.filter(
          (entry) =>
            !deterministic.candidateOrder.some(
              (det) =>
                det.providerId === entry.providerId &&
                det.model === entry.model,
            ),
        );
        activeCandidates = [...deterministic.candidateOrder, ...rest];
        shadowRoleLabel = deterministic.role;
        deterministicReason = deterministic.reason;
      } else {
        activeCandidates = [];
        shadowRoleLabel = deterministic.role;
        deterministicReason = deterministic.reason;
      }
    } else if (
      (usesCoreAutoPreset || effectiveApproach === "manual") &&
      deterministic.candidateOrder.length > 0
    ) {
      const restPool = (isEligible ? eligiblePool : finalCandidates).filter(
        (entry) => !requireLocalOnly || entry.isLocal === true,
      );
      const rest = restPool.filter(
        (entry) =>
          !deterministic.candidateOrder.some(
            (det) =>
              det.providerId === entry.providerId && det.model === entry.model,
          ),
      );
      activeCandidates = [...deterministic.candidateOrder, ...rest];
      shadowRoleLabel = deterministic.role;
      deterministicReason = deterministic.reason;
    }
    if (effectiveApproach === "auto" && !requireLocalOnly) {
      // The role order above is blind to this: a small on-device model must
      // not answer ahead of a connected cloud model just because it is free.
      const roleTop = activeCandidates[0];
      activeCandidates = lastResortModelsLast(activeCandidates, {
        cooldownKeys,
        economy: presetTier === "economy",
      });
      // The role router's sentence names the model it had put first.
      if (activeCandidates[0] !== roleTop) deterministicReason = undefined;
    }
    const chosenTop = activeCandidates[0];
    if (routingPolicyV2.shadowModeEnabled && chosenTop && laneContext.runId) {
      ctx.state.shadowRouteLog.record({
        actualModel: chosenTop.model,
        actualProviderId: chosenTop.providerId,
        actualReason:
          deterministicReason ??
          `Deterministic role selection for ${deterministic.role}.`,
        at: new Date(ctx.state.now()).toISOString(),
        role: deterministic.role,
        runId: laneContext.runId,
        ...(adaptiveTop ? { shadowModel: adaptiveTop.model } : {}),
        ...(adaptiveTop ? { shadowProviderId: adaptiveTop.providerId } : {}),
        shadowReason: adaptiveTop
          ? `Adaptive scorecard engine ranked ${adaptiveTop.providerId}/${adaptiveTop.model} first in shadow mode (zero extra paid inference).`
          : "No adaptive shadow recommendation available.",
        taskCategory: laneContext.taskClassification.category,
      });
    }
  }
  const decision = buildAutoRouteDecision({
    candidates: activeCandidates,
    ...(championForKind ? { champion: championForKind } : {}),
    engineId: targetEngineId,
    locked: pinned?.locked === true || deterministicLocked,
    mode,
    overrides,
    ...(pinned ? { pinned } : {}),
    preset,
    scorecard: taskScorecard,
    taskKind,
  });
  const topCandidate = activeCandidates[0];
  const reusedLoadedLocalModel = Boolean(
    topCandidate &&
    !pinned &&
    loadedLocalModels &&
    loadedLocalModels.size > 0 &&
    isLoadedLocalCandidate(topCandidate, loadedLocalModels),
  );
  const avoidedQuotaPressure = Boolean(
    topCandidate &&
    quotaPressure.size > 0 &&
    candidateQuotaPressure(topCandidate, quotaPressure) === 0 &&
    activeCandidates.some(
      (candidate) => candidateQuotaPressure(candidate, quotaPressure) > 0,
    ),
  );
  return {
    ...(avoidedQuotaPressure ? { avoidedQuotaPressure } : {}),
    candidates: activeCandidates,
    ...(deterministicReason ? { deterministicReason } : {}),
    ...(shadowRoleLabel ? { role: shadowRoleLabel } : {}),
    ...(explorationCandidate ? { explorationCandidate } : {}),
    cooldownKeys,
    decision,
    ...(loadedLocalModels && loadedLocalModels.size > 0
      ? { loadedLocalModels }
      : {}),
    mode,
    preset,
    ...(reusedLoadedLocalModel ? { reusedLoadedLocalModel } : {}),
    ...(pinned?.locked === true || deterministicLocked ? { locked: true } : {}),
    ...(evidenceByRoute.size > 0 ? { evidenceByRoute } : {}),
    ...(pinned ? { pinned } : {}),
  };
}

export function autoRouteEvidence(
  ordered: {
    readonly evidenceByRoute?: ReadonlyMap<
      string,
      { readonly reliabilityPct: number; readonly samples: number }
    >;
  },
  candidate: { readonly model: string; readonly providerId: string },
): {
  readonly evidenceReliabilityPct?: number;
  readonly evidenceSamples?: number;
} {
  const evidence = ordered.evidenceByRoute?.get(
    `${candidate.providerId}::${candidate.model}`,
  );
  return evidence
    ? {
        evidenceReliabilityPct: evidence.reliabilityPct,
        evidenceSamples: evidence.samples,
      }
    : {};
}

/** The plain-English preferred-model fallback when Auto used another route. */
export function autoRoutePreferredFallback(
  ordered: {
    readonly locked?: boolean;
    readonly pinned?: { readonly model: string; readonly providerId: string };
  },
  candidate: { readonly model: string; readonly providerId: string },
): { readonly preferredFallbackLabel?: string } {
  if (!ordered.pinned || ordered.locked === true) return {};
  if (
    ordered.pinned.providerId === candidate.providerId &&
    ordered.pinned.model === candidate.model
  ) {
    return {};
  }
  return { preferredFallbackLabel: `model ${ordered.pinned.model}` };
}

export const LOCAL_ONLY_ROUTE_UNAVAILABLE =
  "Local only needs an available on-device model. Start Ollama or choose a different routing preset in Models & Keys.";

export const LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE =
  "Local only mode is active, so cloud provider requests are blocked. Switch to a local Ollama model or change your routing preset in Models & Keys.";

export function lockedModelUnavailableMessage(choice: {
  readonly model: string;
  readonly providerId: string;
}): string {
  return `Your locked model ${choice.model} is unavailable or cooling down after a failure. Unlock it in Settings → Models → Routing, or restore the provider, to let Auto choose another model.`;
}

export async function rtResolveProvider(
  ctx: FounderRuntimeContext,
  requested: "auto" | FounderRouteProviderId | undefined,
  requirements: ModelRequirements,
  requestedModel?: string,
  configured?: readonly RuntimeProviderDefinition[],
  options?: { readonly strictFreshCatalogue?: boolean },
): Promise<RuntimeProviderDefinition> {
  const allProviders = [...(configured ?? (await rtConfiguredProviders(ctx)))];
  if (requestedModel && (requested === undefined || requested === "auto")) {
    throw new TypeError("A model choice requires an explicit provider route.");
  }

  const explicitLocalOnly =
    requirements.localOnly === true || isLocalOnlyPresetActive(ctx);
  const restrictedLocalOnly =
    requirements.effectiveDataClassification === "restricted" ||
    requirements.dataClassifications.includes("restricted");
  const hardLocalOnly = explicitLocalOnly || restrictedLocalOnly;

  if (explicitLocalOnly && requested && requested !== "auto") {
    const requestedDef = allProviders.find(
      (provider) => provider.id === requested,
    );
    if (
      requestedDef &&
      requestedDef.policy.endpointProfile.dataHandling.local !== true
    ) {
      throw new TypeError(LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE);
    }
  }

  if (requested && requested !== "auto") {
    // Validate route existence and data-classification eligibility first so
    // explicit routes always report their exact canonical reason before
    // capability filtering (and so explicit->auto classification fallback
    // continues to match its sentinel message).
    resolveRuntimeProvider(
      allProviders,
      requested,
      requirements.dataClassifications,
    );
  }

  const providers = hardLocalOnly
    ? allProviders.filter(
        (provider) =>
          provider.policy.endpointProfile.dataHandling.local === true,
      )
    : allProviders;
  if (explicitLocalOnly && providers.length === 0) {
    throw new TypeError(LOCAL_ONLY_ROUTE_UNAVAILABLE);
  }

  let eligibleProviders = providers;
  const allowStaleManualOpenRouter =
    options?.strictFreshCatalogue !== true && requested === "openrouter";
  const needsCapabilityFilter =
    requirements.toolCalling === true ||
    requirements.vision === true ||
    requirements.jsonSchema === true ||
    (requirements.minContextTokens !== undefined &&
      requirements.minContextTokens > 1);
  if (needsCapabilityFilter) {
    const capabilityEligible: RuntimeProviderDefinition[] = [];
    for (const definition of providers) {
      const candidates = requestedModel
        ? definition.policy.endpointProfile.permittedModels.includes(
            requestedModel,
          )
          ? [requestedModel]
          : []
        : definition.policy.endpointProfile.permittedModels;
      for (const model of candidates) {
        if (
          await rtHasBoundedCapability(ctx, definition, model, requirements, {
            allowStaleManualOpenRouter,
          })
        ) {
          capabilityEligible.push({
            ...definition,
            policy: {
              ...definition.policy,
              endpointProfile: {
                ...definition.policy.endpointProfile,
                permittedModels: [model],
              },
            },
          });
          break;
        }
      }
    }
    if (
      requested &&
      requested !== "auto" &&
      !capabilityEligible.some((candidate) => candidate.id === requested)
    ) {
      throw new TypeError(
        "The selected provider is not eligible for the requested model capabilities.",
      );
    }
    eligibleProviders = capabilityEligible;
  }

  const resolved = resolveRuntimeProvider(
    eligibleProviders,
    requested,
    requirements.dataClassifications,
  );
  if (!requestedModel) return resolved;
  if (
    !resolved.policy.endpointProfile.permittedModels.includes(requestedModel)
  ) {
    throw new TypeError("The selected model is no longer enabled.");
  }
  return {
    ...resolved,
    policy: {
      ...resolved.policy,
      endpointProfile: {
        ...resolved.policy.endpointProfile,
        permittedModels: [requestedModel],
      },
    },
  };
}

/** A model's price per million tokens, when it is known. */
export async function rtPriceFor(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  model: string,
  nowMs?: number,
): Promise<ModelFabricModule.ModelPriceV1 | undefined> {
  const accounting = resolveExternalEngineAccounting(definition.id, model, {
    isLocal: definition.policy.endpointProfile.dataHandling.local,
  });
  if (accounting.knownFree || isKnownFreeCliModel(definition.id, model)) {
    return { completionPerMillionTokens: 0, promptPerMillionTokens: 0 };
  }
  if (isLocalCliProviderId(definition.id)) return undefined;
  if (definition.id === "openrouter") {
    const view = await rtCatalogueStore(ctx)
      .view()
      .catch(() => undefined);
    if (view?.fresh !== true) return undefined;
    const listed = view.models.find((entry) => entry.modelId === model);
    return listed?.completionPerMillionTokens !== undefined &&
      listed.promptPerMillionTokens !== undefined
      ? {
          completionPerMillionTokens: listed.completionPerMillionTokens,
          promptPerMillionTokens: listed.promptPerMillionTokens,
        }
      : undefined;
  }
  const fabric = await import("@teyrin/model-fabric");
  const reviewedPrice = fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
    (entry) => entry.provider === definition.id && entry.model === model,
  )?.pricing;
  if (reviewedPrice) {
    return fabric.applyDeepSeekOffPeakPrice(
      definition.id,
      reviewedPrice,
      nowMs,
    );
  }
  const store = rtCatalogueStore(ctx);
  if (
    typeof store.isModelsDevFresh === "function" &&
    (await store.isModelsDevFresh().catch(() => false))
  ) {
    const mdModel = await store
      .resolveModelsDevModel(definition.id, model)
      .catch(() => undefined);
    if (mdModel?.pricing) {
      return fabric.applyDeepSeekOffPeakPrice(
        definition.id,
        mdModel.pricing,
        nowMs,
      );
    }
  }
  return undefined;
}

/**
 * Subscription CLIs that Teyrin sends screenshots to (model-fabric
 * `localCliAcceptsImages`): Claude Code over stream-json, Codex via --image.
 */
const LOCAL_CLI_VISION_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "claude-cli",
  "codex-cli",
]);

/** Whether the resolved provider/model route accepts image inputs. */
export async function rtSupportsVisionFor(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  model: string,
): Promise<boolean> {
  if (isLocalCliProviderId(definition.id)) {
    return LOCAL_CLI_VISION_PROVIDER_IDS.has(definition.id);
  }
  if (definition.policy.endpointProfile.dataHandling.local === true) {
    // Local Ollama models say whether they read images (llava, gemma3,
    // qwen2.5vl and the like), so a free local model can describe screens.
    try {
      const endpointUrl = new URL(definition.policy.endpointProfile.endpoint);
      if (
        endpointUrl.port === "11434" ||
        definition.displayName.toLowerCase().includes("ollama") ||
        ctx.state.usesCustomOllamaProbe
      ) {
        const caps = await ctx.state.probeOllamaModelCapabilities(model, {
          endpoint: new URL("/api/show", endpointUrl.origin).toString(),
        });
        if (caps.capabilities.some((cap) => cap.toLowerCase() === "vision")) {
          return true;
        }
      }
    } catch {
      // Unknown local models are treated as text-only.
    }
  }
  if (definition.id === "openrouter") {
    const view = await rtCatalogueStore(ctx)
      .view()
      .catch(() => undefined);
    if (view?.fresh !== true) return false;
    const listed = view.models.find((entry) => entry.modelId === model);
    if (listed) return listed.supportsImageInput;
  }
  const fabric = await import("@teyrin/model-fabric");
  const reviewed = fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
    (entry) => entry.provider === definition.id && entry.model === model,
  );
  if (reviewed) return reviewed.supportsVision ?? false;
  const store = rtCatalogueStore(ctx);
  if (
    typeof store.isModelsDevFresh === "function" &&
    (await store.isModelsDevFresh().catch(() => false))
  ) {
    const mdModel = await store
      .resolveModelsDevModel(definition.id, model)
      .catch(() => undefined);
    if (mdModel) return mdModel.supportsImageInput;
  }
  return false;
}

/** The models Auto can use, and the owner's choice per kind of task. */
export async function getRouteTableState(ctx: FounderRuntimeContext): Promise<{
  readonly autoRoutingMode: AutoRoutingModeV1;
  readonly routingPreset: RoutingPresetV1;
  readonly cooldowns: readonly {
    readonly key: string;
    readonly remainingMs: number;
  }[];
  readonly kinds: readonly {
    readonly kind: TaskKindV1;
    readonly label: string;
  }[];
  readonly models: readonly {
    readonly label: string;
    readonly model: string;
    readonly providerId: string;
    readonly tier: ModelQualityTier;
  }[];
  readonly table: RouteTableV1;
}> {
  const models = await rtAvailableModels(
    ctx,
    (await rtConfiguredProviders(ctx)).filter(
      (definition) => definition.manualOnly !== true,
    ),
  );
  const now = ctx.state.now();
  const cooldowns = [...rtActiveCooldownKeys(ctx)]
    .map((key) => {
      const expiresAt = ctx.state.routeCooldowns.get(key) ?? now;
      return { key, remainingMs: Math.max(0, expiresAt - now) };
    })
    .filter((entry) => entry.remainingMs > 0)
    .sort((left, right) => left.key.localeCompare(right.key));
  return {
    autoRoutingMode: ctx.runtime.getAutoRoutingMode(),
    routingPreset: ctx.state.founderState.loadRoutingPreset(),
    cooldowns,
    kinds: TASK_KINDS.map((kind) => ({
      kind,
      label: TASK_KIND_LABELS[kind],
    })),
    models: models.map((entry) => ({
      label: entry.label ?? entry.model,
      model: entry.model,
      providerId: entry.providerId,
      tier: entry.tier ?? inferModelTier(entry),
    })),
    table: parseRouteTable(ctx.state.founderState.loadRouteTable()),
  };
}

export async function setRouteTable(
  ctx: FounderRuntimeContext,
  value: unknown,
): Promise<ReturnType<FounderDesktopRuntime["getRouteTableState"]>> {
  const table = parseRouteTable(value);
  const models = await rtAvailableModels(
    ctx,
    (await rtConfiguredProviders(ctx)).filter(
      (definition) => definition.manualOnly !== true,
    ),
  );
  for (const entry of Object.values(table)) {
    if (
      !models.some(
        (model) =>
          model.providerId === entry.providerId && model.model === entry.model,
      )
    )
      throw new TypeError(
        `${entry.model} is not one of your configured models.`,
      );
  }
  ctx.state.founderState.saveRouteTable({ ...table });
  return ctx.runtime.getRouteTableState();
}

const ORCHESTRATION_ROUTE_ROLE_KEYS = [
  "architect",
  "background",
  "reviewer",
  "localWorker",
  "cloudEscalation",
  "research",
  "repair",
  "specialist",
] as const;

export async function getOrchestrationRoutesState(
  ctx: FounderRuntimeContext,
): Promise<FounderOrchestrationRoutesStateV1> {
  const models = await rtAvailableModels(
    ctx,
    (await rtConfiguredProviders(ctx)).filter(
      (definition) => definition.manualOnly !== true,
    ),
  );
  return {
    models: models.map((entry) => ({
      label: entry.label ?? entry.model,
      model: entry.model,
      providerId: entry.providerId,
      tier: entry.tier ?? inferModelTier(entry),
    })),
    routes: ctx.state.founderState.loadOrchestrationRoutes(),
    concurrency: ctx.state.founderState.loadOrchestrationConcurrency(),
    allowUnknownPricedModels:
      ctx.state.founderState.loadAllowUnknownPricedOrchestration(),
    allowUnknownPricedProviders:
      ctx.state.founderState.loadAllowUnknownPricedProviders(),
  };
}

export async function setOrchestrationConcurrency(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderOrchestrationRoutesStateV1> {
  ctx.state.founderState.saveOrchestrationConcurrency(input);
  return ctx.runtime.getOrchestrationRoutesState();
}

export async function setUnknownPricedOrchestration(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderOrchestrationRoutesStateV1> {
  if (typeof input !== "boolean") {
    throw new TypeError("Unknown-price orchestration must be on or off.");
  }
  ctx.state.founderState.saveAllowUnknownPricedOrchestration(input);
  return ctx.runtime.getOrchestrationRoutesState();
}

export async function setUnknownPricedOrchestrationProviders(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderOrchestrationRoutesStateV1> {
  if (
    !Array.isArray(input) ||
    input.some((entry) => typeof entry !== "string")
  ) {
    throw new TypeError(
      "Unknown-price orchestration providers must be a list of provider IDs.",
    );
  }
  ctx.state.founderState.saveAllowUnknownPricedProviders(input);
  return ctx.runtime.getOrchestrationRoutesState();
}

export async function setOrchestrationRoutes(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderOrchestrationRoutesStateV1> {
  if (!isRecord(input)) {
    throw new TypeError("Orchestration routes update must be an object.");
  }
  const { isExecutionEngineId, isReasoningEffort } =
    await import("@teyrin/founder-state");
  const models = await rtAvailableModels(ctx, await rtConfiguredProviders(ctx));
  const next: {
    architect?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    background?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    cloudEscalation?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    localWorker?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    reviewer?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    research?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    repair?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
    specialist?: FounderStateModule.PersistedOrchestrationRouteChoiceV1;
  } = {};
  for (const role of ORCHESTRATION_ROUTE_ROLE_KEYS) {
    const rawChoice = input[role];
    if (rawChoice === undefined || rawChoice === null) {
      continue;
    }
    if (!isRecord(rawChoice)) {
      throw new TypeError(`Orchestration route for ${role} is invalid.`);
    }
    const providerId = rawChoice["providerId"];
    const model = rawChoice["model"];
    if (typeof providerId !== "string" || typeof model !== "string") {
      throw new TypeError(`Orchestration route for ${role} is invalid.`);
    }
    const matched = models.some(
      (entry) => entry.providerId === providerId && entry.model === model,
    );
    if (!matched) {
      throw new TypeError(`${model} is not one of your configured models.`);
    }
    const rawEngineId = rawChoice["engineId"];
    let engineId: FounderStateModule.ExecutionEngineIdV1 | undefined;
    if (
      rawEngineId !== undefined &&
      rawEngineId !== null &&
      rawEngineId !== ""
    ) {
      if (!isExecutionEngineId(rawEngineId)) {
        throw new TypeError(
          `Orchestration route engine for ${role} is invalid.`,
        );
      }
      engineId = rawEngineId;
    }
    const rawReasoningEffort = rawChoice["reasoningEffort"];
    let reasoningEffort: FounderStateModule.ReasoningEffortV1 | undefined;
    if (
      rawReasoningEffort !== undefined &&
      rawReasoningEffort !== null &&
      rawReasoningEffort !== ""
    ) {
      if (!isReasoningEffort(rawReasoningEffort)) {
        throw new TypeError(
          `Orchestration route reasoning effort for ${role} is invalid.`,
        );
      }
      reasoningEffort = rawReasoningEffort;
    }
    next[role] = {
      ...(engineId ? { engineId } : {}),
      ...(rawChoice["locked"] === true ? { locked: true } : {}),
      model,
      providerId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  ctx.state.founderState.saveOrchestrationRoutes(next);
  return ctx.runtime.getOrchestrationRoutesState();
}

export function getAutonomousEvalPolicy(
  ctx: FounderRuntimeContext,
): FounderStateModule.AutonomousEvalPolicyV1 {
  return ctx.state.founderState.loadAutonomousEvalPolicy();
}

export function setAutonomousEvalPolicy(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderStateModule.AutonomousEvalPolicyV1 {
  if (!isRecord(input)) {
    throw new TypeError("Autonomous evaluation policy update is invalid.");
  }
  const current = ctx.state.founderState.loadAutonomousEvalPolicy();
  const next: FounderStateModule.AutonomousEvalPolicyV1 = {
    enabled:
      typeof input["enabled"] === "boolean"
        ? input["enabled"]
        : current.enabled,
    maxCycleBudgetUsd:
      typeof input["maxCycleBudgetUsd"] === "number"
        ? input["maxCycleBudgetUsd"]
        : current.maxCycleBudgetUsd,
    maxWeeklyBudgetUsd:
      typeof input["maxWeeklyBudgetUsd"] === "number"
        ? input["maxWeeklyBudgetUsd"]
        : current.maxWeeklyBudgetUsd,
  };
  ctx.state.founderState.saveAutonomousEvalPolicy(next);
  return ctx.state.founderState.loadAutonomousEvalPolicy();
}

const AUTONOMOUS_EVAL_WEEK_MS = 7 * 24 * 60 * 60 * 1_000;

interface AutonomousEvalLedgerEntryV1 {
  readonly atMs: number;
  readonly costUsd: number;
  readonly model: string;
  readonly providerId: string;
  readonly reservationId: string;
  readonly unknownCost: boolean;
}

const autonomousEvalRunLock = new WeakMap<
  FounderRuntimeContext["state"],
  Promise<AutonomousEvalRunResultV1>
>();
const autonomousEvalActiveReservations = new WeakMap<
  FounderRuntimeContext["state"],
  Map<string, number>
>();

function evalActiveReservationMap(
  ctx: FounderRuntimeContext,
): Map<string, number> {
  let map = autonomousEvalActiveReservations.get(ctx.state);
  if (!map) {
    map = new Map<string, number>();
    autonomousEvalActiveReservations.set(ctx.state, map);
  }
  return map;
}

function loadAutonomousEvalLedger(
  ctx: FounderRuntimeContext,
): AutonomousEvalLedgerEntryV1[] {
  const path = join(ctx.state.secureDirectory, "autonomous-eval-ledger.enc");
  if (!existsSync(path)) return [];
  try {
    const raw = readFileSync(path);
    const decoded = ctx.state.encryption.isEncryptionAvailable()
      ? ctx.state.encryption.decryptString(raw)
      : raw.toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    if (!Array.isArray(parsed)) return [];
    const cutoff = ctx.state.now() - AUTONOMOUS_EVAL_WEEK_MS;
    return parsed.filter(
      (entry): entry is AutonomousEvalLedgerEntryV1 =>
        isRecord(entry) &&
        typeof entry["atMs"] === "number" &&
        Number.isFinite(entry["atMs"]) &&
        entry["atMs"] >= cutoff &&
        typeof entry["costUsd"] === "number" &&
        Number.isFinite(entry["costUsd"]) &&
        entry["costUsd"] >= 0 &&
        typeof entry["model"] === "string" &&
        typeof entry["providerId"] === "string" &&
        typeof entry["reservationId"] === "string" &&
        typeof entry["unknownCost"] === "boolean",
    );
  } catch {
    return [];
  }
}

function saveAutonomousEvalLedger(
  ctx: FounderRuntimeContext,
  entries: readonly AutonomousEvalLedgerEntryV1[],
): void {
  if (ctx.state.closed) return;
  const cutoff = ctx.state.now() - AUTONOMOUS_EVAL_WEEK_MS;
  const pruned = entries.filter((entry) => entry.atMs >= cutoff).slice(-500);
  try {
    mkdirSync(ctx.state.secureDirectory, { mode: 0o700, recursive: true });
    const serialized = JSON.stringify(pruned);
    const payload = ctx.state.encryption.isEncryptionAvailable()
      ? ctx.state.encryption.encryptString(serialized)
      : Buffer.from(serialized, "utf8");
    writeFileSync(
      join(ctx.state.secureDirectory, "autonomous-eval-ledger.enc"),
      payload,
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal persistence error if directory is closing.
  }
}

function committedWeeklyEvalSpendUsd(ctx: FounderRuntimeContext): number {
  const recorded = loadAutonomousEvalLedger(ctx).reduce(
    (sum, entry) => sum + entry.costUsd,
    0,
  );
  let inflight = 0;
  for (const amount of evalActiveReservationMap(ctx).values()) {
    inflight += amount;
  }
  return Number((recorded + inflight).toFixed(6));
}

export async function runAutonomousModelEvaluation(
  ctx: FounderRuntimeContext,
  input?: unknown,
): Promise<AutonomousEvalRunResultV1> {
  if (ctx.state.closed) {
    return {
      candidatesEvaluated: [],
      reservedUsd: 0,
      skippedReason: "disabled_by_policy",
      spentUsd: 0,
      unknownCostProbes: 0,
    };
  }
  // Concurrency guard: prevent overlapping automatic/owner evaluation cycles
  // from double-spending the cycle/weekly budget or racing on scorecard writes.
  if (autonomousEvalRunLock.has(ctx.state)) {
    return {
      candidatesEvaluated: [],
      reservedUsd: 0,
      skippedReason: "concurrent_cycle_active",
      spentUsd: 0,
      unknownCostProbes: 0,
    };
  }
  let evalCandidatesMeta: readonly AvailableModelV1[] = [];
  const runPromise = (async (): Promise<AutonomousEvalRunResultV1> => {
    const record = isRecord(input) ? input : {};
    const triggeredBy =
      record["triggeredBy"] === "owner" ? "owner" : "automatic";
    const maxCandidatesPerRun =
      typeof record["maxCandidatesPerRun"] === "number" &&
      Number.isInteger(record["maxCandidatesPerRun"])
        ? record["maxCandidatesPerRun"]
        : undefined;
    const policy = ctx.state.founderState.loadAutonomousEvalPolicy();
    if (triggeredBy === "automatic" && !policy.enabled) {
      return {
        candidatesEvaluated: [],
        reservedUsd: 0,
        skippedReason: "disabled_by_policy",
        spentUsd: 0,
        unknownCostProbes: 0,
      };
    }
    const hardLocalOnly = isLocalOnlyPresetActive(ctx);
    const configured = (await rtConfiguredProviders(ctx)).filter(
      (definition) =>
        definition.manualOnly !== true &&
        (!hardLocalOnly ||
          definition.policy.endpointProfile.dataHandling.local === true),
    );
    const hasLocalProvider = configured.some(
      (definition) =>
        definition.policy.endpointProfile.dataHandling.local === true,
    );
    if (
      hasLocalProvider &&
      !ctx.state.localModelsDiscoveryCache &&
      typeof ctx.runtime?.discoverLocalModels === "function"
    ) {
      await ctx.runtime.discoverLocalModels(false).catch(() => undefined);
    }
    const available = await rtAvailableModels(ctx, configured, {
      probeLocalCapabilities: hasLocalProvider,
      requiredClassification: "internal",
    });
    const scorecard = ctx.state.modelScorecard.load();
    const weeklySpentUsd = committedWeeklyEvalSpendUsd(ctx);
    const activeMap = evalActiveReservationMap(ctx);
    const candidates = selectAutonomousEvalCandidates({
      allowUnknownPricedModels:
        ctx.state.founderState.loadAllowUnknownPricedOrchestration(),
      allowUnknownPricedProviders:
        ctx.state.founderState.loadAllowUnknownPricedProviders(),
      allowWhenDisabled: triggeredBy === "owner",
      excludedModelsByProvider:
        ctx.state.founderState.loadProviderExcludedModels(),
      ...(maxCandidatesPerRun !== undefined ? { maxCandidatesPerRun } : {}),
      models: available,
      nowMs: ctx.state.now(),
      policy,
      preset: ctx.state.founderState.loadRoutingPreset(),
      scorecard,
      weeklySpentUsd,
    });
    evalCandidatesMeta = available;
    return runBoundedModelEvaluation({
      budgetLedger: {
        reserve(amountUsd) {
          const currentCommitted = committedWeeklyEvalSpendUsd(ctx);
          if (currentCommitted + amountUsd > policy.maxWeeklyBudgetUsd + 1e-9) {
            return { ok: false };
          }
          const reservationId = `eval_res_${randomUUID()}`;
          activeMap.set(reservationId, amountUsd);
          return { ok: true, reservationId };
        },
        settle(reservationId, outcome) {
          activeMap.delete(reservationId);
          const settledCost =
            outcome.actualCostUsd !== undefined && !outcome.unknownCost
              ? outcome.actualCostUsd
              : outcome.reservedUsd;
          const entries = loadAutonomousEvalLedger(ctx);
          entries.push({
            atMs: ctx.state.now(),
            costUsd: Math.max(0, settledCost),
            model: "screening",
            providerId: "eval",
            reservationId,
            unknownCost: outcome.unknownCost,
          });
          saveAutonomousEvalLedger(ctx, entries);
        },
      },
      candidates,
      executeProbe: (model, probe, options) =>
        runBoundedVerificationProbe(ctx, {
          maxCompletionTokens:
            options?.maxCompletionTokens ?? probe.maxCompletionTokens,
          ...(options?.maxExposureUsd !== undefined
            ? { maxExposureUsd: options.maxExposureUsd }
            : {}),
          model: model.model,
          providerId: model.providerId,
          system: probe.system,
          user: probe.user,
        }),
      now: () => new Date(ctx.state.now()),
      policy,
      scorecardStore: ctx.state.modelScorecard,
      triggeredBy,
      weeklySpentUsd,
    });
  })();
  autonomousEvalRunLock.set(ctx.state, runPromise);
  try {
    const evalResult = await runPromise;
    if (evalResult.candidatesEvaluated.length > 0) {
      try {
        const policyV2 = ctx.state.founderState.loadRoutingPolicyV2();
        const existing = recordScreeningResults(
          policyV2.qualificationRecords as unknown as readonly ModelQualificationRecordV1[],
          evalResult.candidatesEvaluated,
          evalCandidatesMeta,
          new Date(ctx.state.now()).toISOString(),
        );
        ctx.state.founderState.saveRoutingPolicyV2({
          qualificationRecords: existing as unknown as readonly Record<
            string,
            unknown
          >[],
        });
      } catch (error) {
        console.warn(
          "[routing] failed to persist autonomous qualification records:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return evalResult;
  } finally {
    if (autonomousEvalRunLock.get(ctx.state) === runPromise) {
      autonomousEvalRunLock.delete(ctx.state);
    }
  }
}

export async function optimizeOrchestrationRoles(
  ctx: FounderRuntimeContext,
): Promise<{
  readonly result: OptimizeOrchestrationRolesResultV1;
  readonly state: FounderOrchestrationRoutesStateV1;
}> {
  const hardLocalOnly = isLocalOnlyPresetActive(ctx);
  const configured = (await rtConfiguredProviders(ctx)).filter(
    (definition) =>
      definition.manualOnly !== true &&
      (!hardLocalOnly ||
        definition.policy.endpointProfile.dataHandling.local === true),
  );
  const available = await rtAvailableModels(ctx, configured);
  const currentRoutes = ctx.state.founderState.loadOrchestrationRoutes();
  const scorecard = ctx.state.modelScorecard.load();
  const goalRuns = await ctx.state.orchestratorRuntime
    .listGoalRuns()
    .catch(() => []);
  const activeCampaignIds = goalRuns
    .filter(
      (run) =>
        run.status === "running" ||
        run.status === "paused" ||
        run.status === "awaiting_merge_approval",
    )
    .map((run) => run.goalRunId);
  const confidentialEligibleProviders = new Set<string>(
    ctx.runtime.getConfidentialCloudProviders(),
  );
  const result = optimizeAllOrchestrationRoles({
    activeCampaignIds,
    availableModels: available,
    confidentialEligibleProviders,
    currentRoutes,
    now: new Date(ctx.state.now()),
    requireVerifiedForProductionCoding: true,
    scorecard,
    scorecardStore: ctx.state.modelScorecard,
  });
  ctx.state.founderState.saveOrchestrationRoutes(result.routes);
  return {
    result,
    state: await ctx.runtime.getOrchestrationRoutesState(),
  };
}

/** Usage for one answer, for showing under it. */
export function usageForRun(
  ctx: FounderRuntimeContext,
  runId: string,
): RunUsageV1 | undefined {
  return ctx.state.usageLog.forRun(runId);
}

/** Today's spend, the last week, and the rolling 30-day monthly spend. */
export function usageSummary(ctx: FounderRuntimeContext) {
  return ctx.state.usageLog.summary();
}

export function getMonthlySpendAlert(
  ctx: FounderRuntimeContext,
): FounderMonthlySpendAlertState {
  return {
    thresholdUsdCents: ctx.state.founderState.loadMonthlySpendAlertUsdCents(),
  };
}

export function setMonthlySpendAlert(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderMonthlySpendAlertState {
  let threshold: unknown = input;
  if (isRecord(input)) {
    const keys = Object.keys(input);
    if (keys.length !== 1 || !keys.includes("thresholdUsdCents")) {
      throw new TypeError("Monthly spend alert update is invalid.");
    }
    threshold = input["thresholdUsdCents"];
  }
  if (
    threshold !== null &&
    (typeof threshold !== "number" || !Number.isSafeInteger(threshold))
  ) {
    throw new TypeError("Monthly spend alert threshold is invalid.");
  }
  ctx.state.founderState.saveMonthlySpendAlertUsdCents(threshold);
  return ctx.runtime.getMonthlySpendAlert();
}

export interface FounderRollingSpendCapsState {
  readonly dailyUsdCents: number | null;
  readonly weeklyUsdCents: number | null;
  readonly monthlyUsdCents: number | null;
  readonly inFlightReservedUsd: number;
}

export function getRollingSpendCaps(
  ctx: FounderRuntimeContext,
): FounderRollingSpendCapsState {
  return {
    ...ctx.state.founderState.loadRollingSpendCaps(),
    inFlightReservedUsd: ctx.state.usageLog.inFlightReservedUsd(),
  };
}

export function setRollingSpendCaps(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderRollingSpendCapsState {
  if (!isRecord(input)) {
    throw new TypeError("Rolling spend caps update must be an object.");
  }
  const keys = Object.keys(input);
  const allowed = new Set([
    "dailyUsdCents",
    "weeklyUsdCents",
    "monthlyUsdCents",
  ]);
  if (
    keys.some((key) => !allowed.has(key)) ||
    !keys.includes("dailyUsdCents") ||
    !keys.includes("weeklyUsdCents") ||
    !keys.includes("monthlyUsdCents")
  ) {
    throw new TypeError("Rolling spend caps update is invalid.");
  }
  ctx.state.founderState.saveRollingSpendCaps({
    dailyUsdCents: input["dailyUsdCents"] as number | null,
    weeklyUsdCents: input["weeklyUsdCents"] as number | null,
    monthlyUsdCents: input["monthlyUsdCents"] as number | null,
  });
  return ctx.runtime.getRollingSpendCaps();
}

/**
 * Enforces Teyrin's configured daily, 7-day weekly, and 30-day monthly rolling
 * spend limits before a model call is dispatched, taking into account recorded
 * `UsageLog` totals plus all active in-flight reservations in main. Local
 * known-free ($0) models and unmetered subscription CLIs remain permitted.
 */
export function rtReserveRollingSpendForProviderCall(
  ctx: FounderRuntimeContext,
  input: {
    readonly reservationId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly isLocal: boolean;
    readonly price: ModelFabricModule.ModelPriceV1 | undefined;
    readonly estimatedPromptTokens: number;
    readonly requestedMaxCompletionTokens: number;
    readonly basePriorSpendUsd?: number;
    readonly minCompletionTokens?: number;
    readonly maxExposureUsd?: number;
  },
): {
  readonly knownFree: boolean;
  readonly maxCompletionTokens: number;
  readonly release: () => void;
} {
  const caps = ctx.state.founderState.loadRollingSpendCaps();
  const accounting = resolveExternalEngineAccounting(
    input.providerId,
    input.modelId,
    { isLocal: input.isLocal },
  );
  const knownFree =
    accounting.knownFree ||
    isKnownFreeCliModel(input.providerId, input.modelId);
  if (knownFree) {
    const res = ctx.state.usageLog.tryReserveRollingSpend({
      caps,
      isKnownFree: true,
      reservationId: input.reservationId,
    });
    if (!res.ok) {
      throw new RollingSpendCapExceededError(res);
    }
    return {
      knownFree: true,
      maxCompletionTokens: input.requestedMaxCompletionTokens,
      release: res.release,
    };
  }

  let effectiveMaxCompletionTokens = input.requestedMaxCompletionTokens;
  let estimatedSpendUsd: number | undefined;
  if (input.price) {
    const promptPerMillion = Math.max(0, input.price.promptPerMillionTokens);
    const completionPerMillion = Math.max(
      0,
      input.price.completionPerMillionTokens,
    );
    const headroomUsd = ctx.state.usageLog.remainingRollingHeadroomUsd(
      caps,
      input.reservationId,
    );
    const promptCostUsd =
      (Math.max(0, input.estimatedPromptTokens) * promptPerMillion) / 1_000_000;
    const minTokens = input.minCompletionTokens ?? 64;
    if (headroomUsd !== undefined && completionPerMillion > 0) {
      const availableForRound = Math.max(
        0,
        headroomUsd - Math.max(0, input.basePriorSpendUsd ?? 0),
      );
      const affordableCompletionTokens = Math.floor(
        (Math.max(0, availableForRound - promptCostUsd) * 1_000_000) /
          completionPerMillion,
      );
      if (affordableCompletionTokens >= minTokens) {
        effectiveMaxCompletionTokens = Math.min(
          effectiveMaxCompletionTokens,
          affordableCompletionTokens,
        );
      } else {
        // Leave effectiveMaxCompletionTokens at least minTokens (capped by
        // requested limit) so tryReserveRollingSpend rejects with the exact
        // breached period and amounts.
        effectiveMaxCompletionTokens = Math.min(
          input.requestedMaxCompletionTokens,
          Math.max(1, minTokens),
        );
      }
    }
    const roundCostUsd =
      promptCostUsd +
      (effectiveMaxCompletionTokens * completionPerMillion) / 1_000_000;
    estimatedSpendUsd =
      Math.max(0, input.basePriorSpendUsd ?? 0) + roundCostUsd;
  }

  const res = ctx.state.usageLog.tryReserveRollingSpend({
    caps,
    ...(estimatedSpendUsd !== undefined ? { estimatedSpendUsd } : {}),
    isKnownFree: false,
    ...(input.maxExposureUsd !== undefined
      ? { maxExposureUsd: input.maxExposureUsd }
      : {}),
    reservationId: input.reservationId,
  });
  if (!res.ok) {
    throw new RollingSpendCapExceededError(res);
  }
  return {
    knownFree: false,
    maxCompletionTokens: effectiveMaxCompletionTokens,
    release: res.release,
  };
}

/**
 * Fast pre-send capability & context check (zero model/network calls) for
 * Phase 4's Context Inspector and pre-send warnings.
 */
export async function preflightChat(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderChatPreflightResultV1> {
  const record = isRecord(input) ? input : {};
  const prompt =
    typeof record["prompt"] === "string"
      ? record["prompt"].slice(0, 32_000)
      : "";
  const conversationId =
    typeof record["conversationId"] === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(record["conversationId"])
      ? record["conversationId"]
      : undefined;
  const activePreset = ctx.state.founderState.loadRoutingPreset();
  const requestedRoute =
    record["routeId"] === undefined ? "auto" : record["routeId"];
  const rawModelId =
    record["modelId"] !== undefined ? record["modelId"] : record["model"];
  const decodedRoute = decodeFounderRouteChoiceV1(requestedRoute, {
    effectivePreset: activePreset,
    label: "Chat provider route",
    ...(rawModelId !== undefined ? { modelId: rawModelId } : {}),
  });
  const routeId: "auto" | FounderRouteProviderId =
    decodedRoute.kind === "provider"
      ? (decodedRoute.providerId as FounderRouteProviderId)
      : "auto";
  const modelId = typeof rawModelId === "string" ? rawModelId : undefined;
  const autoLocalRequested = decodedRoute.kind === "auto_local";
  const autoPresetOverride: AutoPresetTierV1 | undefined =
    decodedRoute.kind === "auto_preset" ? decodedRoute.preset : undefined;
  const approachOverride: "custom" | undefined =
    decodedRoute.kind === "auto_custom" ? "custom" : undefined;
  const hardLocalOnly = activePreset === "local_only" || autoLocalRequested;
  const sensitivity =
    record["sensitivity"] === "confidential" ||
    record["sensitivity"] === "internal" ||
    record["sensitivity"] === "restricted"
      ? record["sensitivity"]
      : undefined;
  const privacyMode: FounderChatPrivacyModeV1 =
    record["privacyMode"] === "incognito" || record["privacyMode"] === "vault"
      ? record["privacyMode"]
      : "standard";
  const isPrivate = privacyMode === "incognito" || privacyMode === "vault";
  const incognitoLocalOnly = record["incognitoLocalOnly"] === true;
  if (privacyMode === "vault") {
    if (!ctx.state.privateVault || !ctx.state.privateVault.isUnlocked()) {
      throw new PrivateVaultLockedError();
    }
  }
  const excludeMemory = record["excludeMemory"] === true || isPrivate;
  const excludedFileIds = Array.isArray(record["excludedFileIds"])
    ? record["excludedFileIds"].filter(
        (id): id is string =>
          typeof id === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id),
      )
    : [];
  const excludedFileIdSet = new Set(excludedFileIds);
  const hasImagesFlag = record["hasImages"] === true;
  const pastedImagesCount =
    typeof record["pastedImagesCount"] === "number" &&
    Number.isSafeInteger(record["pastedImagesCount"]) &&
    record["pastedImagesCount"] > 0
      ? Math.min(record["pastedImagesCount"], 16)
      : 0;

  let conversationFiles: readonly WorkspaceFileManifestEntryV1[] = [];
  let attachedImages: readonly WorkspaceImageAttachmentV1[] = [];
  let conversationTokens = 0;
  if (conversationId) {
    if (privacyMode === "incognito") {
      const incog = ctx.state.incognitoSessions.get(conversationId);
      if (incog) {
        for (const turn of incog.turns) {
          conversationTokens += ctx.state.contextEngine.estimateTokens(
            turn.content,
          );
        }
      }
    } else if (privacyMode === "vault") {
      const vaultRecord =
        ctx.state.privateVault?.getConversation(conversationId);
      if (vaultRecord) {
        for (const msg of vaultRecord.messages) {
          conversationTokens += ctx.state.contextEngine.estimateTokens(
            msg.content,
          );
        }
      }
    } else {
      try {
        conversationFiles = (
          await ctx.state.workspaceFileRuntime.manifest(conversationId)
        ).filter((file) => !excludedFileIdSet.has(file.fileId));
        attachedImages = ctx.state.workspaceFileRuntime
          .images(conversationId)
          .filter((image) => !excludedFileIdSet.has(image.fileId));
      } catch {
        conversationFiles = [];
        attachedImages = [];
      }
      try {
        const projected = ctx.state.contextEngine.conversationPath(
          ctx.state.founderState
            .loadConversation(conversationId)
            .project(ctx.state.session.scope, conversationId),
        );
        for (const entry of projected) {
          conversationTokens += ctx.state.contextEngine.estimateTokens(
            entry.message.content,
          );
        }
      } catch {
        // Unreserved or deleted conversation has no history tokens yet.
      }
    }
  }

  const activeFiles = [
    ...new Set([
      ...conversationFiles.map((file) => file.displayName),
      ...attachedImages.map((image) => image.displayName),
    ]),
  ];

  const projectInstructions = isPrivate
    ? undefined
    : await rtLoadActiveProjectInstructions(ctx);
  const activeProjectInstructionsCount = projectInstructions
    ? projectInstructions.rules.length +
      projectInstructions.skills.length +
      projectInstructions.commands.length
    : 0;
  const activeDecisions = isPrivate
    ? []
    : ctx.state.founderState
        .listProjectDecisions(ctx.state.projectId)
        .filter((entry) => entry.status === "active")
        .slice(0, 15);

  const activeMemoryRecords = excludeMemory
    ? []
    : ctx.state.founderState
        .loadMemory()
        .exportTenantState(ctx.state.session.scope.tenantId)
        .records.filter(
          (candidate) =>
            candidate.status === "active" &&
            candidate.scope.ownerUserId === ctx.state.session.scope.userId &&
            (candidate.scope.type === "user_private" ||
              (candidate.scope.type === "workspace_private" &&
                candidate.scope.scopeId ===
                  ctx.state.session.scope.workspaceId)),
        );
  const activeMemoriesCount = activeMemoryRecords.length;

  let estimatedTokens =
    conversationTokens + ctx.state.contextEngine.estimateTokens(prompt);
  for (const file of conversationFiles) {
    if (file.inlineText) {
      estimatedTokens += ctx.state.contextEngine.estimateTokens(
        file.inlineText,
      );
    }
  }
  for (const memoryRecord of activeMemoryRecords.slice(0, 10)) {
    estimatedTokens += ctx.state.contextEngine.estimateTokens(
      memoryRecord.naturalLanguage,
    );
  }
  if (projectInstructions?.promptBlock) {
    estimatedTokens += ctx.state.contextEngine.estimateTokens(
      projectInstructions.promptBlock,
    );
  }
  for (const decision of activeDecisions) {
    estimatedTokens += ctx.state.contextEngine.estimateTokens(
      `${decision.title}: ${decision.decision} ${decision.rationale}`,
    );
  }
  const pendingImageCount =
    attachedImages.length +
    (pastedImagesCount > 0
      ? pastedImagesCount
      : hasImagesFlag && attachedImages.length === 0
        ? 1
        : 0);

  const promptDecision = prompt.trim()
    ? classifyUserPrompt(prompt, sensitivity)
    : ({
        classification: sensitivity ?? "internal",
        reasonCode: sensitivity ? "user_raised" : "main_default",
      } as const);
  const promptClassification: DataClassification =
    privacyMode === "incognito" && incognitoLocalOnly
      ? "restricted"
      : promptDecision.classification;
  const effectiveClassification = highestDataClassification([
    promptClassification,
    ...conversationFiles.map((file) => file.classification),
    ...attachedImages.map((image) => image.classification),
  ]);
  const classificationReason =
    privacyMode === "incognito" && incognitoLocalOnly
      ? "Incognito local-only mode (on-device models only)"
      : effectiveClassification === "confidential" ||
          effectiveClassification === "restricted"
        ? promptClassification === effectiveClassification
          ? describePromptClassificationReason(
              promptDecision.reasonCode,
              effectiveClassification,
            )
          : effectiveClassification === "restricted"
            ? "attached restricted file"
            : "attached confidential file"
        : undefined;

  const warnings: string[] = [];
  const configured = await rtConfiguredProviders(ctx);
  let resolvedDefinition: RuntimeProviderDefinition | undefined;
  let resolvedModel: string | undefined;
  let resolvedModelLabel: string | undefined;
  let routeReason: string | undefined;
  let supportsVision: boolean | undefined;
  let estimatedCostUsd: number | undefined;
  let preferredProviderId: string | undefined;
  let preferredProviderLabel: string | undefined;
  let explicitRouteWarning: string | undefined;

  if (configured.length === 0) {
    warnings.push(NO_AI_CONNECTED_MESSAGE);
  } else {
    // The run itself only considers models that can use Teyrin's tools when
    // there is one, so a forecast without this could name a different model.
    const usesTools =
      routeId === "auto" &&
      (await rtRouteExists(
        ctx,
        { prompt, routeId: hardLocalOnly ? "auto:local" : "auto" },
        effectiveClassification,
        {
          jsonSchema: true,
          toolCalling: true,
          ...(pendingImageCount > 0 ? { vision: true } : {}),
        },
      ));
    const requirements: ModelRequirements = {
      dataClassifications: [effectiveClassification],
      effectiveDataClassification: effectiveClassification,
      ...(hardLocalOnly ? { localOnly: true } : {}),
      minContextTokens: Math.max(1, estimatedTokens),
      ...(usesTools ? { jsonSchema: true, toolCalling: true } : {}),
      ...(pendingImageCount > 0 && routeId === "auto" ? { vision: true } : {}),
    };
    if (routeId !== "auto") {
      const requestedDef = configured.find((entry) => entry.id === routeId);
      if (requestedDef) {
        preferredProviderId = requestedDef.id;
        preferredProviderLabel = requestedDef.displayName;
      }
      if (
        hardLocalOnly &&
        requestedDef &&
        requestedDef.policy.endpointProfile.dataHandling.local !== true
      ) {
        explicitRouteWarning = LOCAL_ONLY_CLOUD_BLOCKED_MESSAGE;
      } else {
        try {
          resolvedDefinition = await rtResolveProvider(
            ctx,
            routeId,
            requirements,
            modelId,
            configured,
          );
        } catch (error) {
          explicitRouteWarning =
            error instanceof Error
              ? error.message
              : "The selected model is not eligible for this message.";
        }
      }
    }
    if (!resolvedDefinition && routeId === "auto") {
      const taskKind = classifyTurnTaskKind({
        codingSessionActive: Boolean(ctx.state.activeCodeWorkspace),
        hasActiveCodeWorkspace: Boolean(ctx.state.activeCodeWorkspace),
        prompt: prompt || "chat",
        requirements,
      });
      const codingSessionActive = Boolean(ctx.state.activeCodeWorkspace);
      const turnIntent = analyzeConversationTurnIntent({
        codingSessionActive,
        prompt,
      });
      const heavyWorkflow =
        codingSessionActive ||
        turnIntent.hasCodingIntent ||
        turnIntent.hasDocumentIntent ||
        turnIntent.hasFileWriteIntent ||
        conversationWantsComputerControl(prompt, []);
      const { candidates, locked, pinned, preset, deterministicReason } =
        await rtOrderedAutoCandidates(
          ctx,
          taskKind,
          configured,
          [],
          undefined,
          {
            ...(approachOverride ? { approachOverride } : {}),
            ...(autoPresetOverride ? { autoPresetOverride } : {}),
            ...(conversationId ? { conversationId } : {}),
            ...(heavyWorkflow ? { heavyWorkflow: true } : {}),
            taskClassification: classifyNaturalLanguageTaskV1({
              prompt,
              hasProjectFolder: Boolean(ctx.state.activeCodeWorkspace),
              hasImages: pendingImageCount > 0,
              attachmentCount: activeFiles.length + pendingImageCount,
              localOnly:
                hardLocalOnly ||
                effectiveClassification === "restricted" ||
                requirements.localOnly === true,
            }),
            dataClassifications: requirements.dataClassifications,
            ...(hardLocalOnly || requirements.localOnly
              ? { localOnly: true }
              : {}),
          },
        );
      if (locked && candidates.length === 0) {
        warnings.push(
          pinned
            ? lockedModelUnavailableMessage(pinned)
            : (deterministicReason ??
                "The manually locked model is unavailable and fallback is disabled."),
        );
      }
      if (!preferredProviderId && candidates[0]) {
        const topDef = configured.find(
          (entry) => entry.id === candidates[0]!.providerId,
        );
        if (topDef) {
          preferredProviderId = topDef.id;
          preferredProviderLabel = topDef.displayName;
        }
      } else if (
        !preferredProviderId &&
        !locked &&
        !hardLocalOnly &&
        candidates.length === 0 &&
        effectiveClassification === "confidential"
      ) {
        const diagDef = configured.find(
          (entry) =>
            entry.manualOnly !== true &&
            !entry.policy.endpointProfile.dataHandling.local,
        );
        if (diagDef) {
          preferredProviderId = diagDef.id;
          preferredProviderLabel = diagDef.displayName;
        }
      }
      for (const candidate of candidates) {
        try {
          resolvedDefinition = await rtResolveProvider(
            ctx,
            candidate.providerId as FounderRouteProviderId,
            requirements,
            candidate.model,
            configured,
            { strictFreshCatalogue: true },
          );
          routeReason =
            candidate === candidates[0]
              ? locked
                ? "Locked selection"
                : (deterministicReason ??
                  (decodedRoute.kind === "auto_default"
                    ? decodedRoute.displayLabel
                    : `Auto · ${decodedRoute.displayLabel ?? preset}`))
              : "First available fallback for this request";
          break;
        } catch {
          // Try next eligible route.
        }
      }
      if (!resolvedDefinition && requirements.vision === true) {
        // If no vision-capable route is available, fall back to a text-only
        // eligible route so preflight can emit a clear vision warning.
        const textOnlyRequirements: ModelRequirements = {
          dataClassifications: [effectiveClassification],
          effectiveDataClassification: effectiveClassification,
          ...(hardLocalOnly || requirements.localOnly
            ? { localOnly: true }
            : {}),
          minContextTokens: Math.max(1, estimatedTokens),
        };
        for (const candidate of candidates) {
          try {
            resolvedDefinition = await rtResolveProvider(
              ctx,
              candidate.providerId as FounderRouteProviderId,
              textOnlyRequirements,
              candidate.model,
              configured,
              { strictFreshCatalogue: true },
            );
            break;
          } catch {
            // Try next eligible route.
          }
        }
      }
      if (!resolvedDefinition && hardLocalOnly) {
        warnings.push(LOCAL_ONLY_ROUTE_UNAVAILABLE);
      }
      if (!resolvedDefinition && !locked && !hardLocalOnly) {
        try {
          resolvedDefinition = await rtResolveProvider(
            ctx,
            "auto",
            {
              dataClassifications: [effectiveClassification],
              effectiveDataClassification: effectiveClassification,
              minContextTokens: Math.max(1, estimatedTokens),
            },
            undefined,
            configured,
            { strictFreshCatalogue: true },
          );
        } catch {
          // Handled below with plain-English classification guidance.
        }
      }
    }

    if (!resolvedDefinition) {
      if (effectiveClassification === "restricted") {
        warnings.push(
          privacyMode === "incognito" && incognitoLocalOnly
            ? "Incognito local-only mode keeps all data on this computer and requires a local Ollama model."
            : "This message contains restricted content (such as a secret or key) and cannot be sent to cloud providers. Use a local Ollama model or remove the secret.",
        );
      } else if (effectiveClassification === "confidential") {
        warnings.push(
          routeId !== "auto" &&
            preferredProviderLabel &&
            ctx.runtime.getConfidentialCloudProviders().length > 0
            ? `This message looks private (${classificationReason ?? "confidential content"}), and ${preferredProviderLabel} may not see private files yet. Allow ${preferredProviderLabel} in Models & Keys, or switch models.`
            : `This message looks private (${classificationReason ?? "confidential content"}), and no cloud model may see private files yet. Allow one in Models & Keys, or switch to a local model.`,
        );
      } else if (explicitRouteWarning) {
        warnings.push(explicitRouteWarning);
      } else {
        warnings.push(
          "No configured model route is eligible for this request.",
        );
      }
    } else {
      if (
        explicitRouteWarning &&
        explicitRouteWarning !==
          "The selected provider is not eligible for the scoped request data."
      ) {
        warnings.push(explicitRouteWarning);
      }
      if (
        !isPrivate &&
        ctx.state.activeCodeWorkspace &&
        prompt.trim().length > 0 &&
        (CODE_WORKSPACE_PROMPT_RE.test(prompt) ||
          analyzeConversationTurnIntent({ codingSessionActive: true, prompt })
            .hasCodingIntent) &&
        !resolvedDefinition.policy.endpointProfile.dataHandling.local &&
        !resolvedDefinition.policy.dataPolicy.allowedClassifications.includes(
          "confidential",
        )
      ) {
        warnings.push(
          `Reading your project files makes this chat private, and ${resolvedDefinition.displayName} may not see private files yet. Allow ${resolvedDefinition.displayName} in Models & Keys to avoid a pause part-way.`,
        );
      }
      resolvedModel =
        resolvedDefinition.policy.endpointProfile.permittedModels[0];
      if (resolvedModel) {
        resolvedModelLabel = await rtResolvedModelDisplayLabel(
          ctx,
          resolvedDefinition,
          resolvedModel,
        );
        supportsVision = await rtSupportsVisionFor(
          ctx,
          resolvedDefinition,
          resolvedModel,
        );
        if (pendingImageCount > 0 && !supportsVision) {
          warnings.push(
            pendingImageCount === 1
              ? `This chat has an attached image, but ${resolvedModelLabel} does not support image input.`
              : `This chat has attached images, but ${resolvedModelLabel} does not support image input.`,
          );
        }
        const price = await rtPriceFor(ctx, resolvedDefinition, resolvedModel);
        if (price) {
          estimatedCostUsd =
            (estimatedTokens / 1_000_000) * price.promptPerMillionTokens;
        }
        if (resolvedDefinition.id === "openrouter") {
          const catalogueView = await rtCatalogueStore(ctx)
            .view()
            .catch(() => undefined);
          if (
            catalogueView &&
            catalogueView.models.length > 0 &&
            !catalogueView.fresh
          ) {
            warnings.push(
              "The OpenRouter model catalogue is outdated, so pricing and capability metadata could not be verified. Prices are treated as unknown; refresh the OpenRouter catalogue in Settings → Models & Keys.",
            );
          }
        }
        const contextBudget = await rtContextBudget(
          ctx,
          {
            ...(conversationId ? { conversationId } : {}),
            modelId: resolvedModel,
            prompt,
            routeId: resolvedDefinition.id,
          },
          true,
        );
        if (estimatedTokens > Math.round(contextBudget * 0.8)) {
          warnings.push(
            "This conversation is approaching the model context window; older messages will be summarised automatically.",
          );
        }
      }
    }
  }

  const activeProviderId = resolvedDefinition?.id ?? preferredProviderId;
  const activeProviderLabel =
    resolvedDefinition?.displayName ?? preferredProviderLabel;
  const confidentialRouteBlocked =
    configured.length > 0 &&
    !resolvedDefinition &&
    effectiveClassification === "confidential";
  const routeDisplayName =
    resolvedDefinition && resolvedModel
      ? `${resolvedDefinition.displayName} · ${resolvedModelLabel ?? resolvedModel}`
      : undefined;

  return {
    activeFiles,
    activeMemoriesCount,
    activeProjectInstructionsCount,
    ...(activeProviderId ? { activeProviderId } : {}),
    ...(activeProviderLabel ? { activeProviderLabel } : {}),
    classification: effectiveClassification,
    ...(classificationReason ? { classificationReason } : {}),
    confidentialRouteBlocked,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    estimatedTokens,
    ...(configured.length === 0 ? { noAiConnected: true as const } : {}),
    ...(routeDisplayName
      ? {
          routeDisplayName,
          routeReason:
            routeReason ??
            (routeId === "auto" ? "Eligible fallback" : "Manual selection"),
        }
      : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    warnings,
  };
}

/** Every model Auto could choose, with what the catalogue knows of it. */
export async function rtAvailableModels(
  ctx: FounderRuntimeContext,
  configured: readonly RuntimeProviderDefinition[],
  options?: {
    readonly probeLocalCapabilities?: boolean;
    readonly requiredClassification?: DataClassification;
    readonly requiredClassifications?: readonly DataClassification[];
  },
): Promise<readonly AvailableModelV1[]> {
  const catalogue = await rtCatalogueStore(ctx)
    .view()
    .catch(() => undefined);
  const freshCatalogue = catalogue?.fresh === true ? catalogue : undefined;
  const externalPriorIndex =
    ctx.state.founderState?.loadExternalRoutingPriorsEnabled?.() === true
      ? rtExternalPriorsStore(ctx).buildIndex()
      : undefined;
  const fabric = await import("@teyrin/model-fabric");
  const store = rtCatalogueStore(ctx);
  const modelsDevFresh =
    typeof store.isModelsDevFresh === "function"
      ? await store.isModelsDevFresh().catch(() => false)
      : false;
  const modelsDevCatalogue = modelsDevFresh
    ? await store.modelsDevCatalogue().catch(() => undefined)
    : undefined;
  const discoveredLocalModels =
    ctx.state.localModelsDiscoveryCache?.value?.models ?? [];
  const requiredClasses: readonly DataClassification[] =
    options?.requiredClassifications &&
    options.requiredClassifications.length > 0
      ? options.requiredClassifications
      : [options?.requiredClassification ?? "internal"];
  const models: AvailableModelV1[] = [];
  for (const definition of configured) {
    const isCli = isLocalCliProviderId(definition.id);
    const local = definition.policy.endpointProfile.dataHandling.local;
    const accepted =
      definition.policy.endpointProfile.dataHandling.acceptedClassifications;
    const allowed = definition.policy.dataPolicy.allowedClassifications;
    const permitsDataClass =
      Array.isArray(accepted) && Array.isArray(allowed)
        ? requiredClasses.every(
            (classification) =>
              allowed.includes(classification) &&
              accepted.includes(classification),
          )
        : undefined;
    for (const model of definition.policy.endpointProfile.permittedModels) {
      const accounting = resolveExternalEngineAccounting(definition.id, model, {
        isLocal: local,
      });
      const subscription = accounting.billingModel === "subscription_unmetered";
      const knownFreeCli = isKnownFreeCliModel(definition.id, model);
      const cliSpec = isCli
        ? localCliModelSpecFor(definition.id, model)
        : undefined;
      const listed =
        definition.id === "openrouter"
          ? freshCatalogue?.models.find((entry) => entry.modelId === model)
          : undefined;
      const staleListed =
        definition.id === "openrouter" && !listed
          ? catalogue?.models.find((entry) => entry.modelId === model)
          : undefined;
      const reviewed = isCli
        ? undefined
        : fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
            (entry) =>
              entry.provider === definition.id && entry.model === model,
          );
      const modelsDev =
        !isCli &&
        definition.id !== "openrouter" &&
        !reviewed &&
        modelsDevCatalogue
          ? fabric.resolveModelsDevModel(
              modelsDevCatalogue,
              definition.id,
              model,
            )
          : undefined;
      const discoveredLocal = local
        ? discoveredLocalModels.find(
            (entry) =>
              (entry.serverId === definition.id ||
                (definition.id === "ollama" && entry.serverId === "ollama")) &&
              entry.id === model,
          )
        : undefined;
      let probedOllamaTools: boolean | undefined;
      let probedOllamaThinking: boolean | undefined;
      let probedOllamaVision: boolean | undefined;
      if (
        local &&
        options?.probeLocalCapabilities === true &&
        typeof ctx.state.probeOllamaModelCapabilities === "function" &&
        (discoveredLocal?.supportsTools === undefined ||
          discoveredLocal?.supportsThinking === undefined ||
          discoveredLocal?.supportsVision === undefined)
      ) {
        try {
          const endpointUrl = new URL(
            definition.policy.endpointProfile.endpoint,
          );
          if (
            endpointUrl.port === "11434" ||
            definition.displayName.toLowerCase().includes("ollama") ||
            ctx.state.usesCustomOllamaProbe
          ) {
            const caps = await ctx.state.probeOllamaModelCapabilities(model, {
              endpoint: new URL("/api/show", endpointUrl.origin).toString(),
            });
            if (caps.capabilities.length > 0 || caps.hasToolsTemplate) {
              const lowerCaps = caps.capabilities.map((c) => c.toLowerCase());
              probedOllamaTools = caps.supportsNativeTools;
              if (caps.capabilities.length > 0) {
                probedOllamaThinking = lowerCaps.includes("thinking");
                probedOllamaVision = lowerCaps.includes("vision");
              }
            }
          }
        } catch {
          // Leave unknown local capabilities undefined.
        }
      }
      const contextTokens =
        cliSpec?.contextTokens ??
        (isCli ? 128_000 : undefined) ??
        listed?.contextTokens ??
        reviewed?.contextTokens ??
        modelsDev?.contextTokens;
      const completionPerMillionTokens =
        accounting.knownFree || knownFreeCli
          ? 0
          : (listed?.completionPerMillionTokens ??
            reviewed?.pricing?.completionPerMillionTokens ??
            modelsDev?.pricing?.completionPerMillionTokens);
      const promptPerMillionTokens =
        accounting.knownFree || knownFreeCli
          ? 0
          : (listed?.promptPerMillionTokens ??
            reviewed?.pricing?.promptPerMillionTokens ??
            modelsDev?.pricing?.promptPerMillionTokens);
      const supportsImageInput = isCli
        ? LOCAL_CLI_VISION_PROVIDER_IDS.has(definition.id)
        : local
          ? (probedOllamaVision ?? discoveredLocal?.supportsVision)
          : (listed?.supportsImageInput ??
            reviewed?.supportsVision ??
            modelsDev?.supportsImageInput);
      const supportsTools = isCli
        ? true
        : local
          ? (probedOllamaTools ?? discoveredLocal?.supportsTools)
          : (listed?.supportsToolCalling ??
            reviewed?.supportsToolCalling ??
            modelsDev?.supportsToolCalling);
      const supportsStructuredOutput = isCli
        ? undefined
        : (listed?.supportsStructuredOutput ??
          reviewed?.supportsJsonSchema ??
          modelsDev?.supportsStructuredOutput);
      const supportsThinking = local
        ? (probedOllamaThinking ?? discoveredLocal?.supportsThinking)
        : (listed?.supportsReasoning ??
          reviewed?.supportsReasoning ??
          modelsDev?.supportsReasoning);
      const label =
        cliSpec?.label ??
        listed?.displayName ??
        staleListed?.displayName ??
        reviewed?.displayName ??
        modelsDev?.displayName ??
        model;
      const base: AvailableModelV1 = {
        ...(completionPerMillionTokens !== undefined
          ? { completionPerMillionTokens }
          : {}),
        ...(promptPerMillionTokens !== undefined
          ? { promptPerMillionTokens }
          : {}),
        ...(permitsDataClass !== undefined ? { permitsDataClass } : {}),
        ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
        ...(supportsStructuredOutput !== undefined
          ? { supportsStructuredOutput }
          : {}),
        ...(supportsThinking !== undefined ? { supportsThinking } : {}),
        ...(supportsTools !== undefined ? { supportsTools } : {}),
        ...(contextTokens ? { contextTokens } : {}),
        ...(local ? { isLocal: true } : {}),
        ...(subscription ? { isSubscription: true } : {}),
        label,
        model,
        providerId: definition.id,
      };
      const externalPrior = matchExternalPriorForModel(
        base,
        externalPriorIndex,
      );
      models.push({
        ...base,
        ...(externalPrior ? { externalPrior } : {}),
        tier: cliSpec?.tier ?? inferModelTier(base),
      });
    }
  }
  return models;
}

export async function rtHasBoundedCapability(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  model: string,
  requirements: ModelRequirements,
  options?: { readonly allowStaleManualOpenRouter?: boolean },
): Promise<boolean> {
  if (!definition.policy.endpointProfile.permittedModels.includes(model)) {
    return false;
  }
  if (
    isLocalCliProviderId(definition.id) &&
    requirements.vision === true &&
    !LOCAL_CLI_VISION_PROVIDER_IDS.has(definition.id)
  ) {
    return false;
  }
  const fabric = await import("@teyrin/model-fabric");
  const accepted =
    definition.policy.endpointProfile.dataHandling.acceptedClassifications;
  const maximumClassification =
    (["restricted", "confidential", "internal", "public"] as const).find(
      (classification) => accepted.includes(classification),
    ) ?? "public";
  const dataPolicy: ModelFabricModule.ModelDataPolicy = {
    local: definition.policy.endpointProfile.dataHandling.local,
    maximumClassification,
    residencies: [
      ...definition.policy.endpointProfile.dataHandling.residencies,
    ].sort(),
    zeroRetention: definition.policy.endpointProfile.dataHandling.zeroRetention,
  };
  let capability: ModelFabricModule.ModelCapability | undefined;
  if (definition.id === "openrouter") {
    const freshCapabilities = await rtCatalogueStore(ctx).permittedCapabilities(
      {
        dataPolicy,
        roles: ["reasoner"],
      },
    );
    capability = freshCapabilities.find(
      (candidate) =>
        candidate.provider === "openrouter" && candidate.model === model,
    );
    if (!capability) {
      const view = await rtCatalogueStore(ctx)
        .view()
        .catch(() => undefined);
      const listed = view?.models.find((entry) => entry.modelId === model);
      // Stale catalogue metadata is last-known-good for display only. Automatic
      // capability checks must not trust an expired price or capability flag.
      if (listed && view?.fresh === true) {
        capability = {
          availability: listed.availability,
          contextTokens:
            listed.contextTokens ?? definition.policy.limits.maxPromptTokens,
          dataPolicy,
          displayName: listed.displayName,
          effectiveFrom: new Date(0).toISOString(),
          model,
          ...(listed.completionPerMillionTokens !== undefined &&
          listed.promptPerMillionTokens !== undefined
            ? {
                pricing: {
                  completionPerMillionTokens: listed.completionPerMillionTokens,
                  currency: "USD" as const,
                  promptPerMillionTokens: listed.promptPerMillionTokens,
                },
              }
            : {}),
          provider: "openrouter",
          roles: ["reasoner"],
          supportsJsonSchema: listed.supportsStructuredOutput,
          supportsReasoning: listed.supportsReasoning,
          supportsToolCalling: listed.supportsToolCalling,
          supportsVision: listed.supportsImageInput,
        };
      } else if (
        !view ||
        view.models.length === 0 ||
        options?.allowStaleManualOpenRouter === true
      ) {
        // OpenRouter catalogue has not populated yet, or the owner manually
        // chose an already-selected model while the catalogue is stale: allow
        // interactive chat under policy defaults (unknown price, no vision)
        // while still enforcing dataPolicy.
        capability = rtConfiguredChatModelCapability(
          ctx,
          definition,
          model,
          dataPolicy,
          undefined,
        );
      }
    }
  } else {
    const reviewed = fabric.REVIEWED_MODEL_CATALOGUE_V1.find(
      (candidate) =>
        candidate.provider === definition.id && candidate.model === model,
    );
    if (reviewed) {
      capability = rtConfiguredChatModelCapability(
        ctx,
        definition,
        model,
        dataPolicy,
        reviewed,
      );
    } else {
      const store = rtCatalogueStore(ctx);
      const mdFresh =
        typeof store.isModelsDevFresh === "function"
          ? await store.isModelsDevFresh().catch(() => false)
          : false;
      const mdModel = mdFresh
        ? await store
            .resolveModelsDevModel(definition.id, model)
            .catch(() => undefined)
        : undefined;
      capability = mdModel
        ? {
            availability: mdModel.availability,
            contextTokens:
              mdModel.contextTokens ?? definition.policy.limits.maxPromptTokens,
            dataPolicy,
            displayName: mdModel.displayName,
            effectiveFrom: new Date(0).toISOString(),
            model,
            ...(mdModel.pricing ? { pricing: mdModel.pricing } : {}),
            provider: definition.id,
            roles: ["reasoner"],
            supportsJsonSchema: mdModel.supportsStructuredOutput,
            supportsReasoning: mdModel.supportsReasoning,
            supportsToolCalling: mdModel.supportsToolCalling,
            supportsVision: mdModel.supportsImageInput,
          }
        : rtConfiguredChatModelCapability(
            ctx,
            definition,
            model,
            dataPolicy,
            undefined,
          );
    }
  }
  if (!capability) return false;
  // A local model says for itself whether it reads images. The turn asks the
  // same question before sending one, so the two must agree.
  if (
    requirements.vision === true &&
    capability.supportsVision !== true &&
    definition.policy.endpointProfile.dataHandling.local === true &&
    (await rtSupportsVisionFor(ctx, definition, model))
  ) {
    capability = { ...capability, supportsVision: true };
  }
  const registry = new fabric.CapabilityRegistry();
  registry.register(capability);
  const request: ModelRequest = {
    contractVersion: "2026-08-30",
    id: "capability_check",
    messages: [
      {
        content: [{ text: "capability check", type: "text" }],
        id: "capability_check_message",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model,
    requirements,
    role: "reasoner",
    taskId: "capability_check",
  };
  return registry
    .eligible(request, new Date(ctx.state.now()))
    .some(
      (candidate) =>
        candidate.provider === definition.id && candidate.model === model,
    );
}

export function rtConfiguredChatModelCapability(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  model: string,
  dataPolicy: ModelFabricModule.ModelDataPolicy,
  reviewed: ModelFabricModule.ModelCapability | undefined,
): ModelFabricModule.ModelCapability {
  const embeddingOnly = /embed|bge|e5-|gte-/iu.test(model);
  const cliBridge = isLocalCliProviderId(definition.id);
  const cliContextTokens = cliBridge
    ? (localCliModelSpecFor(definition.id, model)?.contextTokens ?? 128_000)
    : undefined;
  const accounting = resolveExternalEngineAccounting(definition.id, model, {
    isLocal: dataPolicy.local === true,
  });
  return {
    availability: reviewed?.availability ?? "available",
    contextTokens:
      cliContextTokens ??
      reviewed?.contextTokens ??
      definition.policy.limits.maxPromptTokens,
    dataPolicy,
    displayName: reviewed?.displayName ?? model,
    effectiveFrom: new Date(0).toISOString(),
    model,
    ...(reviewed?.pricing
      ? { pricing: reviewed.pricing }
      : accounting.knownFree
        ? {
            pricing: {
              completionPerMillionTokens: 0,
              currency: "USD" as const,
              promptPerMillionTokens: 0,
            },
          }
        : {}),
    provider: definition.id,
    roles: ["reasoner"],
    supportsJsonSchema: embeddingOnly
      ? false
      : (reviewed?.supportsJsonSchema ?? true),
    ...(reviewed?.supportsReasoning !== undefined
      ? { supportsReasoning: reviewed.supportsReasoning }
      : {}),
    supportsToolCalling: embeddingOnly
      ? false
      : (reviewed?.supportsToolCalling ?? true),
    supportsVision: cliBridge
      ? LOCAL_CLI_VISION_PROVIDER_IDS.has(definition.id)
      : (reviewed?.supportsVision ?? false),
  };
}

export async function rtPeekToolProfileRouteHint(
  ctx: FounderRuntimeContext,
  chat: FounderChatInput,
  runClassification: DataClassification,
  incognitoLocalOnly: boolean,
  codingSessionActive: boolean,
  hasImages: boolean,
  hasActiveCodeWorkspace: boolean,
  scheduledReadOnly: boolean,
  recentMessages?: readonly ToolProfileRecentMessageV1[],
  heavyWorkflow?: boolean,
  conversationId?: string,
): Promise<{
  readonly isLocalModel: boolean;
  readonly isLowerTrustCloud?: boolean;
  readonly modelTier?: ToolProfileModelTierV1;
  readonly providerId?: string;
}> {
  const allowedLowerTrustProviders =
    rtLoadMemoryAllowedLowerTrustProviders(ctx);
  const recordPrivacyHint = (
    providerId: string | undefined,
    modelId: string | undefined,
    routeConfig: {
      readonly endpoint?: string;
      readonly isLocal?: boolean;
      readonly zeroRetention?: boolean;
    },
  ): boolean => {
    const isLowerTrust = isLowerTrustCloudModelOrProvider(
      providerId,
      modelId,
      routeConfig,
    );
    const inferred = inferCloudProviderIdFromModel(modelId);
    const explicitlyAllowed =
      (providerId !== undefined &&
        allowedLowerTrustProviders.has(providerId.toLowerCase())) ||
      (inferred !== undefined &&
        allowedLowerTrustProviders.has(inferred.toLowerCase()));
    const shouldWithhold = isLowerTrust && !explicitlyAllowed;
    rtRecordTurnLowerTrustMemoryHint(ctx, chat.prompt, shouldWithhold);
    return isLowerTrust;
  };

  const activePreset = ctx.state.founderState?.loadRoutingPreset?.();
  const decoded = decodeFounderRouteChoiceV1(chat.routeId ?? "auto", {
    effectivePreset: activePreset,
    label: "Chat provider route",
    ...(chat.modelId !== undefined ? { modelId: chat.modelId } : {}),
  });
  const hardLocalOnly =
    incognitoLocalOnly ||
    runClassification === "restricted" ||
    activePreset === "local_only" ||
    decoded.kind === "auto_local";
  if (hardLocalOnly) {
    rtRecordTurnLowerTrustMemoryHint(ctx, chat.prompt, false);
    return {
      isLocalModel: true,
      isLowerTrustCloud: false,
      ...(chat.modelId
        ? {
            modelTier: inferModelTier({
              model: chat.modelId,
              providerId: "ollama",
            }),
          }
        : {}),
    };
  }
  if (decoded.kind === "provider") {
    const providerRouteId = decoded.providerId;
    const isLocalModel = providerRouteId === "ollama";
    let matchedDef: RuntimeProviderDefinition | undefined;
    if (!isLocalModel) {
      try {
        const { configured } = await rtLoadProvidersForRun(
          ctx,
          scheduledReadOnly,
        );
        matchedDef = configured.find((entry) => entry.id === providerRouteId);
      } catch {
        matchedDef = undefined;
      }
    }
    const effectiveModelId =
      chat.modelId ?? matchedDef?.policy.endpointProfile.permittedModels[0];
    const isLowerTrustCloud = recordPrivacyHint(
      providerRouteId,
      effectiveModelId,
      {
        ...(matchedDef?.policy.endpointProfile.endpoint
          ? { endpoint: matchedDef.policy.endpointProfile.endpoint }
          : {}),
        isLocal:
          isLocalModel ||
          matchedDef?.policy.endpointProfile.dataHandling.local === true,
        zeroRetention:
          matchedDef?.policy.endpointProfile.dataHandling.zeroRetention ===
          true,
      },
    );
    return {
      isLocalModel,
      isLowerTrustCloud,
      providerId: providerRouteId,
      ...(chat.modelId
        ? {
            modelTier: inferModelTier({
              model: chat.modelId,
              providerId: providerRouteId,
            }),
          }
        : {}),
    };
  }
  try {
    const { configured } = await rtLoadProvidersForRun(ctx, scheduledReadOnly);
    if (configured.length === 0) {
      rtRecordTurnLowerTrustMemoryHint(ctx, chat.prompt, false);
      return { isLocalModel: false, isLowerTrustCloud: false };
    }
    const kind = classifyTurnTaskKind({
      codingSessionActive,
      hasActiveCodeWorkspace,
      prompt: chat.prompt,
      ...(recentMessages ? { recentMessages } : {}),
      requirements: { vision: hasImages },
    });
    const ordered = await rtOrderedAutoCandidates(
      ctx,
      kind,
      configured,
      [],
      new Set(),
      {
        ...(decoded.kind === "auto_custom"
          ? { approachOverride: "custom" as const }
          : {}),
        ...(decoded.kind === "auto_preset"
          ? { autoPresetOverride: decoded.preset }
          : {}),
        ...(conversationId ? { conversationId } : {}),
        heavyWorkflow:
          heavyWorkflow === true || kind === "coding" || kind === "reasoning",
      },
    );
    const top = ordered.candidates[0];
    if (top) {
      const topDef = configured.find((entry) => entry.id === top.providerId);
      const isLowerTrustCloud = recordPrivacyHint(top.providerId, top.model, {
        ...(topDef?.policy.endpointProfile.endpoint
          ? { endpoint: topDef.policy.endpointProfile.endpoint }
          : {}),
        isLocal:
          top.isLocal === true ||
          topDef?.policy.endpointProfile.dataHandling.local === true,
        zeroRetention:
          topDef?.policy.endpointProfile.dataHandling.zeroRetention === true,
      });
      return {
        isLocalModel: top.isLocal === true,
        isLowerTrustCloud,
        modelTier: top.tier ?? inferModelTier(top),
        providerId: top.providerId,
      };
    }
  } catch {
    // Best-effort hint for tool profile sizing; route selection enforces policy later.
  }
  rtRecordTurnLowerTrustMemoryHint(ctx, chat.prompt, false);
  return { isLocalModel: false, isLowerTrustCloud: false };
}
