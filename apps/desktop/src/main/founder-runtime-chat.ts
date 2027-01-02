import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  BoundedChatLoopContextMessageV1,
  ChatLoopVerificationStatusV1,
  CodingVerificationEvaluationV1,
  ResolvedModelRoute,
  TaskHandoverRecordV2,
} from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type {
  DataClassification,
  ModelEvent,
  ModelExecutionPolicyV2,
  ModelRequest,
  ModelRequirements,
  SourceCitation,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};
import { NO_AI_CONNECTED_MESSAGE } from "./chat-errors.js";
import { getRepoMapPromptBlock } from "./code-repo-map.js";
import { workspaceRunsOnHost } from "./code-workspaces.js";
import { CodingPerformanceTelemetryTrackerV1 } from "./coding-performance-telemetry.js";
import {
  CodingVerificationTracker,
  classifyCodingScorecardOutcomeV1,
  createCodingStopHook,
  runAuthorisedMissingVerificationV1,
} from "./coding-verification.js";
import {
  CommandOutputBufferStoreV1,
  formatCommandFailureDigestV1,
} from "./command-output-evidence.js";
import { hostRunApprovalKey } from "./host-run-approval.js";
import type { ToolWriteRequestV1 } from "./connector-tools.js";
import { PLAN_PREVIEW_CHARS, PLAN_TOOL_NAME } from "./plan-tool.js";
import { repairConversationClassifications } from "./conversation-classification-repair.js";
import { resolveExternalEngineAccounting } from "./external-engine-accounting.js";
import {
  type FounderRouteProviderId,
  type RuntimeProviderDefinition,
  classifyModelTierForTelemetry,
  estimateRuntimeScheduledCostUsdCents,
  isFastTierModelV1,
  isKnownFreeCliModel,
  isLocalCliProviderId,
  isSubscriptionBackedCliProvider,
  localCliDefaultModelFor,
  localCliDisplayNameFor,
  localCliFastModelFor,
  localCliModelLabelFor,
  runtimeScheduledProviderPolicy,
} from "./local-cli-providers.js";
import {
  type TaskKindV1,
  classifyTask,
  formatAutoRouteReason,
  isCandidateCooledDown,
} from "./model-routes.js";
import {
  accountHasNativeWebSearch,
  requestTextAllowsNativeWebSearch,
  turnAllowsNativeWebSearch,
} from "./native-web-search.js";
import {
  type ModelScorecardEventInputV1,
  type ModelScorecardOutcomeV1,
  isVerifiedScorecardTaskKind,
} from "./model-scorecard.js";
import {
  PrivateVaultLockedError,
  type PrivateVaultMessageV1,
} from "./private-vault.js";
import { expandSlashCommand } from "./project-instructions.js";
import {
  OFFICE_MULTI_ARTIFACT_REQUEST,
  ORCHESTRATE_REQUEST,
  stripAutoModeLeadIn,
} from "./chat-auto-mode.js";
import {
  classifyUserPrompt,
  describePromptClassificationReason,
} from "./prompt-classification.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  type FounderProviderId,
} from "./provider-profiles.js";
import {
  GOOGLE_WORKSPACE_NO_ELIGIBLE_PROVIDER_MESSAGE,
  GoogleWorkspaceRouteBlockedError,
  filterGoogleWorkspaceCompliantProviders,
  formatGoogleWorkspaceBlockedMessage,
  isGoogleWorkspaceCompliantRoute,
  isGoogleWorkspaceToolName,
  promptTargetsGoogleWorkspace,
  withOpenRouterGoogleWorkspaceZdrPolicy,
} from "./google-workspace-isolation.js";
import {
  assembleChatTurnToolsAndContext,
  hasComplexPriorUserTurnV1,
  isAutoQuickGeneralChatV1,
} from "./founder-runtime-chat-tools.js";
import {
  assertCompanionAttachmentsInContext,
  rtChatLoopLimits,
  rtReconcileOrphanedLoopRuns,
  recordUnusedSteeringNotes,
  rtSaveExtendedChatRunMetadata,
} from "./founder-runtime-executions.js";
import {
  extractPlaceGallerySubjectV1,
  fetchPublicGeneralCardPhotoV1,
  fetchPublicPlaceGalleryV1,
  isSafePublicPlacePhraseV1,
  type PlaceGalleryWebEvidenceV1,
} from "./place-images.js";
import {
  fetchNearbyPlacesV1,
  findSettlementsV1,
  mapForAnswerV1,
  type NearbyPlacesV1,
} from "./place-map.js";
import {
  answerCardPhotoPagesV1,
  checkAnswerCardsV1,
  checkAnswerCardsWithPhotosV1,
  extractPersonalBlockedTokensV1,
  wantsProductPicksV1,
} from "./answer-cards.js";
import { rememberCardPhotosV1 } from "./card-photos.js";
import { extractTownSubjectV1, type TownSubjectV1 } from "./town-subject.js";
import { computeVerifiedQuoteComparisonGuidanceV1 } from "./quote-comparison.js";
import {
  extractValidatedRichCardsFromToolOutput,
  mergeValidatedRichCardsIntoReply,
  sanitizeModelRequestInlineDataImages,
  stripInlineDataImagesFromText,
  type ValidatedRichCardV1,
} from "./rich-answer-cards.js";
import {
  AsyncEventQueue,
  applyHouseAnswerStyleAndLocalMemoryGuard,
  classifyPersonalChatContextV1,
  filterCrossConversationRecallForTurnV1,
  formatExplicitTodayTomorrowGroundingV1,
  isEverydayPersonalOutingOrLifePrompt,
  assertFounderChatInput,
  createEphemeralLoopPersistence,
  formatCodingVerificationNotice,
  formatRedactedPreview,
  highestDataClassification,
  isCodingRelatedPrompt,
  isReadOnlyReviewTurn,
  resolveProjectContext,
  rtActiveSession,
  regionalStyleHintV1,
} from "./founder-runtime-helpers.js";
import {
  getAlwaysAllowedTools,
  listProjectArtifacts,
  rtProjectSettingsStore,
} from "./founder-runtime-integrations.js";
import {
  buildProjectContinuityContextV1,
  prioritiseProjectRecallHitsV1,
} from "./project-continuity.js";
import { rtCodeWorkspaces } from "./founder-runtime-workspaces.js";
import {
  keepOnlyMemoriesUsedInReply,
  rtActiveProjectDecisionsContext,
  rtAfterChatTurn,
  rtLoadActiveProjectInstructions,
  rtLoadLocalOnlyMemoryTexts,
  rtLoadRelevanceGatedMemoryForTurn,
  rtPrequerySemanticRecall,
  rtRememberAutomaticChatStatement,
} from "./founder-runtime-memory.js";
import {
  rtEstimateEscalationTargetProfile,
  rtStreamOrchestrateChat,
} from "./founder-runtime-orchestrator.js";
import {
  rtStreamNonGitOrchestrateChat,
  shouldUseNonGitOrchestrator,
} from "./non-git-orchestrator.js";
import {
  MidTaskEscalationMonitorV1,
  classifyEscalationTouchedFiles,
  compileEscalationHandoverV2,
  type MidTaskEscalationEvaluationV1,
} from "./mid-task-escalation.js";
import { resolveTaskRouteV1, type TaskRouteDecisionV1 } from "./task-router.js";
import {
  recordWebSearchToolRoundV1,
  rtConfiguredProviders,
  rtIsClaudeCliMcpEnabled,
  rtLoadProvidersForRun,
  rtReadProviderCredential,
  rtStreamOllamaRoute,
  rtWebResearchSession,
} from "./founder-runtime-providers.js";
import {
  backgroundErrorName,
  bridgeNativeCliApprovalRequest,
  classifyTurnTaskKind,
  fitModelRequestToPromptTokenLimit,
  isHeavyAutoLane,
  takeMatchingStep,
} from "./founder-runtime-routing-helpers.js";
import { conversationWantsComputerControl } from "./computer-intent.js";
import {
  LOCAL_ONLY_ROUTE_UNAVAILABLE,
  autoRouteEvidence,
  autoRoutePreferredFallback,
  lockedModelUnavailableMessage,
  rtClearRouteFailure,
  rtOrderedAutoCandidates,
  rtPeekToolProfileRouteHint,
  rtPriceFor,
  rtRecordRouteFailure,
  rtReserveRollingSpendForProviderCall,
  rtResolveProvider,
  rtRouteExists,
  rtSupportsVisionFor,
} from "./founder-runtime-routing.js";
import {
  RollingSpendCapExceededError,
  type SpendProvenanceV1,
} from "./usage-log.js";
import { classifyNaturalLanguageTaskV1 } from "./task-classifier.js";
import {
  routingPresetFromAutoTier,
  type AutoPresetTierV1,
} from "./auto-role-router.js";
import {
  type ChatTurnMutableState,
  type FounderChatEvidenceSource,
  type FounderChatInput,
  type FounderChatModeV1,
  type FounderChatPrivacyModeV1,
  type FounderChatStreamEventV1,
  type FounderRuntimeContext,
  type FounderStreamChatOptions,
  type FounderToolProgressV1,
} from "./founder-runtime-types.js";
import {
  type ConversationTurnIntentV1,
  type ToolProfileRecentMessageV1,
  analyzeConversationTurnIntent,
  CONSTRUCTION_DOCUMENT_RE,
  TRADE_DOCUMENT_RE,
} from "./tool-profiles.js";
import {
  getActiveCodeWorkspace,
  getCodeWorkspaceRoot,
  rtFriendlyModelLabel,
  rtHostGitClient,
  rtPeekOrWarmCodeRemoteStatus,
  rtRecordScorecardEvent,
  rtRecordVerifiedScorecardOutcome,
} from "./founder-runtime-workspaces.js";
import { startStepTimer, type StepTimerV1 } from "./step-timing.js";
import { buildWeatherTools } from "./weather-tools.js";
import {
  isDegradedWikipediaFallbackSearchV1,
  isWikipediaReferenceLocatorV1,
} from "./web-research-session.js";

const LOCAL_ASK_EXPLICIT_TOOL_CUE_PATTERNS: readonly RegExp[] = [
  // File paths, extensions, or explicit workspace/file actions
  /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/|\.\.?\/)?[\w.-]+\/[\w./-]+/u,
  /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|cpp|c|h|json|yaml|yml|toml|md|txt|csv|pdf|docx|xlsx|pptx|html|css|sql|sh|ps1)\b/iu,
  /\b(?:file|files|folder|folders|directory|directories|workspace|attachment|attachments|upload|uploaded|list\s+files|read\s+(?:the|this|my|a)\s+file)\b/iu,
  // Documents & artifacts
  /\b(?:document|documents|docx|pptx|xlsx|pdf|powerpoint|slide\s*deck|slides|spreadsheet|word\s+doc|workbook|artifact|programme|gantt|drawings?)\b/iu,
  CONSTRUCTION_DOCUMENT_RE,
  TRADE_DOCUMENT_RE,
  // Code, repo, git, shell
  /\b(?:roadmap|codebase|repo|repository|git|github|commit|branch|diff|pull\s+request|stack\s*trace|compile|lint|typecheck|test\s*suite|run\s+tests|debug|refactor|terminal|shell|command)\b/iu,
  // Web search, URLs, weather, live info
  /https?:\/\/\S+/iu,
  /\b(?:web\s*search|search\s+(?:the\s+)?web|search\s+online|look\s+up|website|webpage|url|fetch|weather|forecast|temperature|latest\s+news|stock\s+price)\b/iu,
  // Connectors: email, calendar, Notion, Drive, MCP
  /\b(?:email|emails|gmail|outlook|inbox|calendar|meeting|meetings|notion|google\s+drive|onedrive|sharepoint|slack|linear|jira|connector|mcp)\b/iu,
  // Browser & computer control
  /\b(?:browser|playwright|chromium|computer|screen|screenshot|click|type\s+into|scroll|mouse|keyboard|desktop|window|gui|navigate\s+to)\b/iu,
  // Memory remember / recall / explicit user preferences
  /\b(?:remember|recall|forget|memorize|memorise|saved\s+memory|memories|what\s+did\s+i\s+(?:say|tell)|my\s+(?:preferences?|favourite|favorite)|i\s+(?:always\s+)?prefer)\b/iu,
  // Explicit tool invocation
  /\b(?:tools?|inspect\s+[\w./-]+)\b/iu,
];

/**
 * Returns true when a prompt (or turn intent) explicitly calls for tools,
 * files, documents, code, web lookup, connectors, browser/computer control, or memory.
 */
export function hasExplicitToolOrActionCue(
  prompt: string,
  turnIntent?: ConversationTurnIntentV1,
): boolean {
  if (
    turnIntent &&
    (turnIntent.hasCodingIntent ||
      turnIntent.hasDocumentIntent ||
      turnIntent.hasConnectorIntent ||
      turnIntent.hasFileWriteIntent)
  ) {
    return true;
  }
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  return LOCAL_ASK_EXPLICIT_TOOL_CUE_PATTERNS.some((pattern) =>
    pattern.test(trimmed),
  );
}

const HARD_ROUTE_FAILURE_RE =
  /\b(?:401|402|403|insufficient.?balance|available api credit|out of (?:usage )?credits|credits or payment limit|spending limit|billing|unauthori[sz]ed|invalid.?api.?key|blocked this request|weekly limit|invalid[_\s-]?model|model[_\s-]?not[_\s-]?found|unknown model|provider model unsupported|not supported by your current subscription plan|model isn['’]?t supported|not installed|enoent)\b/iu;

const RATE_LIMIT_ROUTE_FAILURE_RE =
  /\b(?:402|429|quota|rate.?limit|weekly limit|daily limit|hit (?:your|its) limit|limit reached|usage.?limit|out of (?:usage )?credits|credits or payment limit)\b/iu;

/**
 * Returns true only for hard auth, billing/credit, unsupported-model, or
 * missing-CLI failures where same-route retries cannot recover and an
 * immediate route cooldown is warranted. Transient 5xx/429/network/timeout
 * blips return false so cooldown recording is deferred until failover
 * actually excludes the route.
 */
export function isHardRouteFailureError(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  if (status === 401 || status === 402 || status === 403) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return HARD_ROUTE_FAILURE_RE.test(message);
}

function isRateLimitRouteError(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  if (status === 402 || status === 429) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return RATE_LIMIT_ROUTE_FAILURE_RE.test(message);
}

/**
 * Stable F01-safe memoisation key for unchanged multi-round route resolution.
 * Any classification escalation, excluded-route change, vision/localOnly/tool
 * requirement change produces a distinct key and forces fresh resolution.
 */
export function buildRouteResolutionMemoKey(
  requirements: ModelRequirements,
  routeOptions?: {
    readonly excludedRoutes?: readonly {
      readonly model: string;
      readonly provider: string;
    }[];
  },
): string {
  const excludedDigest = (routeOptions?.excludedRoutes ?? [])
    .map((entry) => `${entry.provider}::${entry.model}`)
    .sort()
    .join("|");
  const classifications = [...new Set(requirements.dataClassifications)]
    .sort()
    .join(",");
  const residency = [...new Set(requirements.dataResidency ?? [])]
    .sort()
    .join(",");
  return [
    requirements.effectiveDataClassification,
    classifications,
    excludedDigest,
    requirements.vision === true ? "v1" : "v0",
    requirements.toolCalling === true ? "t1" : "t0",
    requirements.jsonSchema === true ? "j1" : "j0",
    requirements.localOnly === true ? "l1" : "l0",
    requirements.zeroRetention === true ? "z1" : "z0",
    residency,
    String(requirements.maxCostGbp ?? ""),
    String(requirements.maxLatencyMs ?? ""),
  ].join("\u001f");
}

function googleConversationAuditHash(conversationId: string): string {
  return createHash("sha256")
    .update(conversationId, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function googleBlockedProviderLabel(providerId: string): string {
  const builtIn = BUILT_IN_FOUNDER_PROVIDERS.find(
    (provider) => provider.id === providerId,
  );
  if (builtIn) return builtIn.displayName;
  if (providerId === "generic") return "Generic OpenAI-compatible";
  if (providerId === "teyrin") return "Teyrin plan";
  if (providerId === "ollama") return "Ollama (local)";
  if (isLocalCliProviderId(providerId)) {
    return localCliDisplayNameFor(providerId);
  }
  return providerId;
}

import {
  PLACE_GALLERY_COMPLETION_WAIT_MS,
  QUICK_CANDIDATE_HARD_REJECT_RE,
  QUICK_PREFETCH_TIMEOUT_MS,
  type QuickEverydayPrefetchFactKindV1,
  type QuickEverydayPublicPrefetchPlanV1,
  type QuickWeatherFastPathPlanV1,
  applyQuickEverydayFreePlanReasoningEffortV1,
  applyQuickEverydayOllamaReasoningEffortV1,
  containsPersonOrSpatialShopClauseV1,
  detectAmbiguousShopOrPersonVenueClarificationV1,
  extractConfirmedPublicPlacesFromRecentMessagesV1,
  formatPrefetchedPublicWebContextMessage,
  hasPrefetchedKeyFactsV1,
  intersectOpeningHoursWithWeatherWindowV1,
  isBareAmbiguousChainBrandV1,
  isConfirmedPublicDestinationV1,
  isPossessivePersonalNameWithoutPublicVenueV1,
  isWeatherThresholdFollowUpV1,
  planQuickEverydayPublicPrefetchV1,
  planQuickWeatherFastPathV1,
  resolveKnownOfficialVenueUrlV1,
  sanitizeAssistantSourceTagsV1,
  stripLeadingSocialOrPersonPrepositionClauseV1,
} from "./everyday-public-prefetch.js";
export {
  PLACE_GALLERY_COMPLETION_WAIT_MS,
  type QuickEverydayPrefetchFactKindV1,
  type QuickEverydayPublicPrefetchPlanV1,
  type QuickWeatherFastPathPlanV1,
  applyQuickEverydayFreePlanReasoningEffortV1,
  applyQuickEverydayOllamaReasoningEffortV1,
  containsPersonOrSpatialShopClauseV1,
  detectAmbiguousShopOrPersonVenueClarificationV1,
  extractConfirmedPublicPlacesFromRecentMessagesV1,
  formatPrefetchedPublicWebContextMessage,
  hasPrefetchedKeyFactsV1,
  intersectOpeningHoursWithWeatherWindowV1,
  isBareAmbiguousChainBrandV1,
  isConfirmedPublicDestinationV1,
  isPossessivePersonalNameWithoutPublicVenueV1,
  isWeatherThresholdFollowUpV1,
  planQuickEverydayPublicPrefetchV1,
  planQuickWeatherFastPathV1,
  resolveKnownOfficialVenueUrlV1,
  sanitizeAssistantSourceTagsV1,
  stripLeadingSocialOrPersonPrepositionClauseV1,
};

function extractCitationClaimFromReply(
  replyText: string,
  sourceId: string,
  idx: number,
): string | undefined {
  if (!replyText) return undefined;
  const candidateIds = [sourceId.trim(), `cite-${idx + 1}`, String(idx + 1)]
    .filter(Boolean)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  if (candidateIds.length === 0) return undefined;
  const markerRe = new RegExp(
    `\\[\\[(?:cite|source):(?:${candidateIds.join("|")})\\]\\]`,
    "iu",
  );
  const match = markerRe.exec(replyText);
  if (!match || match.index === undefined) return undefined;
  const before = replyText.slice(Math.max(0, match.index - 260), match.index);
  const after = replyText.slice(
    match.index + match[0].length,
    Math.min(replyText.length, match.index + match[0].length + 60),
  );
  const lastBreak = Math.max(
    before.lastIndexOf("\n"),
    before.lastIndexOf(". "),
    before.lastIndexOf("! "),
    before.lastIndexOf("? "),
  );
  const start =
    lastBreak >= 0 ? lastBreak + (before[lastBreak] === "\n" ? 1 : 2) : 0;
  const rawClause = `${before.slice(start)}${after.split(/\n|[.!?]\s/u)[0] ?? ""}`;
  const cleaned = rawClause
    .replace(/\[\[(?:cite|source):[^\]]+\]\]/giu, "")
    .replace(/^[#>*\s•-]+/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
  return cleaned.length >= 6 ? cleaned : undefined;
}

const PLACE_MAP_COMPLETION_WAIT_MS = 3_000;

export async function* streamChat(
  rawCtx: FounderRuntimeContext,
  input: unknown,
  searchSources?: (
    query: string,
  ) => Promise<readonly FounderChatEvidenceSource[]>,
  options?: FounderStreamChatOptions,
): AsyncGenerator<FounderChatStreamEventV1> {
  const privacyMode = (input as { privacyMode?: unknown } | null | undefined)
    ?.privacyMode;
  const timing = startStepTimer(
    "chat",
    privacyMode === undefined || privacyMode === "standard",
  );
  try {
    yield* streamTimedChat(rawCtx, input, timing, searchSources, options);
  } finally {
    // A chat that stops before the AI is asked still shows where it got to.
    timing.finish();
  }
}

async function* streamTimedChat(
  rawCtx: FounderRuntimeContext,
  input: unknown,
  timing: StepTimerV1,
  searchSources?: (
    query: string,
  ) => Promise<readonly FounderChatEvidenceSource[]>,
  options?: FounderStreamChatOptions,
): AsyncGenerator<FounderChatStreamEventV1> {
  const turnState: ChatTurnMutableState = {
    estimatedCostUsdCents: 0,
    googleWorkspaceIsolated: false,
    hasSeenUntrustedToolOutput: false,
    observedClassification: "public",
    resolvedProvider: undefined,
  };

  const requestedChat = assertFounderChatInput(input);
  const ctx = resolveProjectContext(
    rawCtx,
    requestedChat.projectId !== undefined
      ? requestedChat.projectId
      : options?.execution?.projectId,
  );
  const reviewOnly = isReadOnlyReviewTurn(
    ctx,
    requestedChat,
    options?.execution?.userEventId,
  );
  const rawChat: FounderChatInput = reviewOnly
    ? { ...requestedChat, chatMode: "ask", runUntilComplete: false }
    : requestedChat;
  const activeProjectSettings =
    (rawChat.privacyMode ?? "standard") === "standard" && ctx.state.projectId
      ? rtProjectSettingsStore(ctx).get(ctx.state.projectId)
      : undefined;
  const chat: FounderChatInput = (() => {
    if (
      !activeProjectSettings?.preferredModelId ||
      rawChat.modelId ||
      (rawChat.routeId &&
        rawChat.routeId !== "auto" &&
        !rawChat.routeId.startsWith("auto:"))
    ) {
      return rawChat;
    }
    const pref = activeProjectSettings.preferredModelId.trim();
    const colonIdx = pref.indexOf(":");
    if (colonIdx > 0) {
      const providerPart = pref.slice(0, colonIdx) as NonNullable<
        FounderChatInput["routeId"]
      >;
      const modelPart = pref.slice(colonIdx + 1).trim();
      return {
        ...rawChat,
        ...(modelPart ? { modelId: modelPart } : {}),
        routeId: providerPart,
      };
    }
    return {
      ...rawChat,
      modelId: pref,
    };
  })();
  const privacyMode: FounderChatPrivacyModeV1 = chat.privacyMode ?? "standard";
  const isPrivate = privacyMode === "incognito" || privacyMode === "vault";
  if (privacyMode === "vault") {
    if (!ctx.state.privateVault || !ctx.state.privateVault.isUnlocked()) {
      throw new PrivateVaultLockedError();
    }
    ctx.state.privateVault.touchActivity();
  }
  const resolvedConversationId = isPrivate
    ? (chat.conversationId ??
      options?.execution?.conversationId ??
      (privacyMode === "incognito"
        ? `incog_${randomUUID()}`
        : `vault_${randomUUID()}`))
    : chat.conversationId;
  if (!resolvedConversationId) {
    throw new TypeError("Main-issued conversation identifier is required.");
  }
  if (
    !isPrivate &&
    (resolvedConversationId.startsWith("incog_") ||
      resolvedConversationId.startsWith("vault_"))
  ) {
    throw new TypeError(
      "Private conversation identifiers require their matching privacyMode.",
    );
  }
  const effectiveExcludeMemory = chat.excludeMemory === true || isPrivate;
  if (!isPrivate) {
    ctx.state.founderState.bindConversationOrigin(resolvedConversationId);
    if (chat.attachmentIds?.length) {
      assertCompanionAttachmentsInContext(
        ctx,
        resolvedConversationId,
        chat.attachmentIds,
      );
    }
    repairConversationClassifications({
      conversationId: resolvedConversationId,
      founderState: ctx.state.founderState,
      scope: ctx.state.session.scope,
    });
  }
  const persistedGoogleIsolated = isPrivate
    ? ctx.state.ephemeralGoogleWorkspaceConversations?.has(
        resolvedConversationId,
      ) === true
    : ctx.state.founderState.isConversationGoogleWorkspaceIsolated(
        resolvedConversationId,
      );
  turnState.googleWorkspaceIsolated = persistedGoogleIsolated;
  const googleWorkspaceRoutingRequired =
    persistedGoogleIsolated ||
    (Boolean(options?.services?.google) &&
      promptTargetsGoogleWorkspace(chat.prompt, {
        hasOtherCalendarConnected: Boolean(options?.services?.microsoft),
        hasOtherMailConnected: Boolean(options?.services?.microsoft),
      }));
  const markConversationGoogleIsolated = (): void => {
    turnState.googleWorkspaceIsolated = true;
    cachedResolvedRoute = undefined;
    if (isPrivate) {
      ctx.state.ephemeralGoogleWorkspaceConversations ??= new Set();
      ctx.state.ephemeralGoogleWorkspaceConversations.add(
        resolvedConversationId,
      );
    } else {
      ctx.state.founderState.markConversationGoogleWorkspaceIsolated(
        resolvedConversationId,
      );
    }
  };
  if (
    googleWorkspaceRoutingRequired &&
    chat.routeId &&
    chat.routeId !== "auto" &&
    !chat.routeId.startsWith("auto:") &&
    !isGoogleWorkspaceCompliantRoute({
      modelId: chat.modelId,
      providerId: chat.routeId,
    })
  ) {
    console.info("[google-workspace-isolation] blocked", {
      conversationHash: googleConversationAuditHash(resolvedConversationId),
      providerId: chat.routeId,
      reason: "non_compliant_provider",
    });
    throw new GoogleWorkspaceRouteBlockedError({
      code: "google_workspace_route_blocked",
      message: formatGoogleWorkspaceBlockedMessage(
        googleBlockedProviderLabel(chat.routeId),
        chat.routeId,
        chat.modelId,
      ),
      providerName: googleBlockedProviderLabel(chat.routeId),
      reason: "non_compliant_provider",
    });
  }
  const promptClassificationDecision = classifyUserPrompt(
    chat.prompt,
    chat.sensitivity,
  );
  const baseInputClassification = options?.execution
    ? {
        classification: options.execution.inputClassification,
        reasonCode: promptClassificationDecision.reasonCode,
      }
    : promptClassificationDecision;
  const inputClassification =
    privacyMode === "incognito" && chat.incognitoLocalOnly === true
      ? {
          classification: "restricted" as const,
          reasonCode: "user_raised" as const,
        }
      : baseInputClassification;
  if (!options?.execution && !effectiveExcludeMemory) {
    const convTitle = ctx.state.founderState.findConversation(
      resolvedConversationId,
    )?.title;
    await rtRememberAutomaticChatStatement(
      ctx,
      chat.prompt,
      inputClassification.classification,
      {
        conversationId: resolvedConversationId,
        ...(convTitle ? { conversationTitle: convTitle } : {}),
      },
    );
  }
  const requestId = options?.execution?.requestId ?? randomUUID();
  const taskId = options?.execution?.taskId ?? `task_${requestId}`;
  const readProviderCredential = (
    providerId: Exclude<FounderProviderId, "ollama">,
    configurationDigest?: string,
  ) => rtReadProviderCredential(ctx, providerId, configurationDigest);
  const createBoundedProviderAdapter = ctx.state.createBoundedProviderAdapter;
  const createLocalCliAdapter = ctx.state.createLocalCliAdapter;
  const isScheduled = options?.scheduledReadOnly === true;
  const isUnattended = isScheduled || options?.unattended === true;
  const isGuestSession = chat.author !== undefined && chat.author !== "owner";
  const claudeMcpConnectorsOptIn = rtIsClaudeCliMcpEnabled(ctx);
  const chatFolder = isPrivate
    ? null
    : requestedChat.codeWorkspaceId !== undefined
      ? requestedChat.codeWorkspaceId
      : ctx.state.founderState.loadConversationFolder(resolvedConversationId);
  const useCodingFolder =
    !isPrivate &&
    chatFolder !== null &&
    (chatFolder !== undefined ||
      Boolean(ctx.state.projectId) ||
      (requestedChat.intent !== "chat" &&
        (requestedChat.chatMode !== "ask" ||
          requestedChat.intent === "work" ||
          ctx.state.codingConversations.has(resolvedConversationId))));
  const activeCodeWorkspace = useCodingFolder
    ? getActiveCodeWorkspace(ctx, chatFolder ?? undefined)
    : undefined;
  const activeCodeWorkspaceRoot = getCodeWorkspaceRoot(activeCodeWorkspace);
  const nativeWorkspaceRoot = useCodingFolder
    ? (activeCodeWorkspaceRoot ??
      (chatFolder === undefined ? ctx.state.grantedProjectRoot : undefined))
    : undefined;
  // Set once this turn's files, classification and web consent are known.
  let nativeWebSearchTurnAllowed: () => boolean = () => false;
  // Pages the signed-in account's own search showed it during this reply.
  const searchedPages = new Map<string, string | undefined>();
  const localCliAdapters = new Map<string, ModelFabricModule.ProviderAdapter>();
  const getLocalCliAdapter = (
    providerId: ModelFabricModule.LocalCliProviderId,
    policy: ModelExecutionPolicyV2,
  ): ModelFabricModule.ProviderAdapter => {
    const key = `${providerId}:${policy.endpointProfile.id}:${policy.endpointProfile.permittedModels.join(",")}:${policy.limits.maxPromptTokens}:${policy.limits.maxCompletionTokens}:${policy.limits.timeoutMs}:${policy.dataPolicy.zeroRetentionRequired}`;
    let adapter = localCliAdapters.get(key);
    if (!adapter) {
      adapter = createLocalCliAdapter({
        allowNativeWebSearch: (request) =>
          nativeWebSearchTurnAllowed() &&
          requestTextAllowsNativeWebSearch(request),
        onWebPages: (pages) => {
          for (const { photoUrl, url } of pages.slice(0, 40)) {
            if (searchedPages.size < 400) {
              searchedPages.set(url, photoUrl ?? searchedPages.get(url));
            }
          }
        },
        policy,
        providerId,
      });
      localCliAdapters.set(key, adapter);
    }
    return adapter;
  };
  const createAdapterFor = (
    definition: RuntimeProviderDefinition,
    policy: ModelExecutionPolicyV2,
  ): ModelFabricModule.ProviderAdapter => {
    if (isLocalCliProviderId(definition.id)) {
      const isOpenCode = definition.id === "opencode-cli";
      const claudeMcpRequested =
        definition.id === "claude-cli" && claudeMcpConnectorsOptIn;
      const hasActiveNativeSession = ctx.state.nativeCliSessionPool
        .listActiveSessions()
        .some(
          (active) =>
            active.providerId === definition.id &&
            active.conversationId === resolvedConversationId,
        );
      const nativeModeRequested =
        isOpenCode ||
        (!reviewOnly &&
          (ctx.state.nativeCliSessionsEnabled ||
            options?.nativeCliSession === true ||
            hasActiveNativeSession ||
            claudeMcpRequested));
      if (nativeModeRequested) {
        if (isUnattended || isGuestSession || claudeMcpRequested) {
          ctx.state.assertNativeCliSessionPolicy({
            ...(claudeMcpRequested ? { allowClaudeMcpConnectors: true } : {}),
            ...(isGuestSession ? { guestSession: true } : {}),
            providerId: definition.id,
            ...(isScheduled ? { scheduled: true } : {}),
            ...(isUnattended ? { unattended: true } : {}),
          });
        }
        const allowMcpConnectorsForTurn =
          claudeMcpRequested &&
          !isUnattended &&
          !isScheduled &&
          !isGuestSession;
        const effectiveWorkspaceRoot =
          nativeWorkspaceRoot ??
          (allowMcpConnectorsForTurn
            ? (() => {
                const safeDir =
                  resolvedConversationId
                    .replace(/[^A-Za-z0-9_-]/gu, "_")
                    .slice(0, 64) || "default";
                const chatSandbox = join(
                  tmpdir(),
                  "teyrin-claude-chat",
                  safeDir,
                );
                mkdirSync(chatSandbox, { recursive: true });
                return chatSandbox;
              })()
            : undefined);
        const nativeProtocol = ctx.state.nativeSessionProtocolFor(
          definition.id,
        );
        if (nativeProtocol && !isPrivate && effectiveWorkspaceRoot) {
          const fallbackAdapter = isOpenCode
            ? undefined
            : getLocalCliAdapter(definition.id, policy);
          return ctx.state.createNativeCliProviderAdapter({
            ...(allowMcpConnectorsForTurn ? { allowMcpConnectors: true } : {}),
            conversationId: resolvedConversationId,
            ...(fallbackAdapter ? { fallbackAdapter } : {}),
            fallbackToOneShot: !isOpenCode,
            ...(isGuestSession ? { guestSession: true } : {}),
            onApprovalRequest: (approvalRequest, approvalSignal) =>
              bridgeNativeCliApprovalRequest(
                approvalRequest,
                options?.approveWrite,
                approvalSignal,
                {
                  ...(options?.evaluateApprovalPolicy
                    ? {
                        evaluateApprovalPolicy: options.evaluateApprovalPolicy,
                      }
                    : {}),
                  ...(options?.isApprovalDenied
                    ? { isApprovalDenied: options.isApprovalDenied }
                    : {}),
                  ...(ctx.state.projectId
                    ? { projectId: ctx.state.projectId }
                    : {}),
                  workspaceId:
                    activeCodeWorkspace?.id ??
                    ctx.state.session.scope.workspaceId,
                  worktreePath: effectiveWorkspaceRoot,
                },
              ),
            policy,
            providerId: definition.id,
            sandboxMode: nativeWorkspaceRoot ? "workspace-write" : "read-only",
            ...(isOpenCode
              ? {
                  resolveCommand: async () =>
                    (
                      await import("@teyrin/model-fabric")
                    ).findOpenCodeCliPath(),
                }
              : {}),
            ...(isScheduled ? { scheduled: true } : {}),
            sessionPool: ctx.state.nativeCliSessionPool,
            ...(isUnattended ? { unattended: true } : {}),
            workspaceRoot: effectiveWorkspaceRoot,
          });
        }
        if (isOpenCode) {
          throw new TypeError(
            "OpenCode needs an open coding folder before it can start a session.",
          );
        }
      }
      return getLocalCliAdapter(definition.id, policy);
    }
    return createBoundedProviderAdapter({
      ...(definition.id === "teyrin"
        ? {
            extraHeaders: () => ctx.state.planModels?.topUpConsentHeaders?.(),
          }
        : {}),
      policy,
    });
  };
  const streamAdapterFor = (
    definition: RuntimeProviderDefinition,
    policy: ModelExecutionPolicyV2,
    request: ModelRequest,
    apiKey: string,
    streamOptions?: {
      readonly maxCompletionTokens?: number;
      readonly maxPromptTokens?: number;
      readonly maxWallClockMs?: number;
      readonly onToolDraft?: (draft: {
        readonly characters: number;
        readonly name?: string;
      }) => void;
      readonly signal?: AbortSignal;
      readonly thinkingStallTimeoutMs?: number;
    },
  ): AsyncIterable<ModelEvent> => {
    const provider = createAdapterFor(definition, policy);
    if (definition.id !== "ollama") {
      return provider.stream(request, { apiKey }, streamOptions);
    }
    return rtStreamOllamaRoute(
      ctx,
      definition,
      policy,
      provider,
      request,
      apiKey,
      streamOptions,
    );
  };
  const failedProviderIds = new Set<string>();
  let sawRateLimitFailure = false;
  const recordRouteFailure = (
    providerId: string,
    model: string,
    error: unknown,
    signal?: AbortSignal,
  ) => {
    const outcome = rtRecordRouteFailure(ctx, providerId, model, error, signal);
    if (outcome.isProviderWide) {
      failedProviderIds.add(providerId);
    }
    if (outcome.isRateLimited) {
      sawRateLimitFailure = true;
    }
    return outcome;
  };
  const clearRouteFailure = (providerId: string, model: string) =>
    rtClearRouteFailure(ctx, providerId, model);
  const nowMs = () => ctx.state.now();
  const recordScorecard = (input: ModelScorecardEventInputV1) => {
    if (!isPrivate) {
      rtRecordScorecardEvent(ctx, input);
    }
  };
  const friendlyModelLabel = (providerId: string, modelId: string) =>
    rtFriendlyModelLabel(ctx, providerId, modelId);
  turnState.resolvedProvider = undefined;
  let lastProviderFailureError: unknown;
  let pendingDeferredRouteFailure:
    | {
        readonly error: unknown;
        readonly model: string;
        readonly providerId: string;
      }
    | undefined;
  let cachedResolvedRoute:
    | {
        readonly memoKey: string;
        readonly provider: RuntimeProviderDefinition;
        readonly route: ResolvedModelRoute;
      }
    | undefined;
  let taskKind: TaskKindV1 | undefined;
  const turnStartedAt = ctx.state.now();
  let completedTurnProviderId: string | undefined;
  let mixedTurnRoutes = false;
  let completedTurnModelId: string | undefined;
  turnState.estimatedCostUsdCents = 0;
  // What this request used, priced from the catalogue, for the usage log.
  let currentPrice: ModelFabricModule.ModelPriceV1 | undefined;
  const { classifyExecutionFailureV1 } = await import("@teyrin/chat-runtime");
  const {
    estimateRequestTokens,
    getProviderReportedCostUsd,
    usageCostUsd,
    parseModelsDevRevision,
  } = await import("@teyrin/model-fabric");
  const runUsage: {
    cacheCreationTokens?: number;
    cacheReadTokens?: number;
    completionTokens: number;
    costUsd: number | undefined;
    model: string;
    promptTokens: number;
    provider: string;
  } = {
    completionTokens: 0,
    costUsd: 0,
    model: "",
    promptTokens: 0,
    provider: "",
  };
  let providerReportedRounds = 0;
  let tokenEstimatedRounds = 0;
  let unknownCostRounds = 0;
  let turnKnownPaidSpendUsd = 0;
  let usageRoundSeq = 0;
  const activeRunId = options?.execution?.runId ?? requestId;
  const persistRunUsageCheckpoint = (): void => {
    if (isPrivate || runUsage.promptTokens + runUsage.completionTokens <= 0) {
      return;
    }
    const preservedCost =
      turnKnownPaidSpendUsd > 0 || unknownCostRounds === 0
        ? turnKnownPaidSpendUsd
        : undefined;
    const spendProvenance: SpendProvenanceV1 =
      unknownCostRounds > 0
        ? "unknown_reserved"
        : providerReportedRounds > 0 && tokenEstimatedRounds === 0
          ? "provider_reported"
          : "token_estimated";
    try {
      ctx.state.usageLog.record({
        ...(runUsage.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: runUsage.cacheCreationTokens }
          : {}),
        ...(runUsage.cacheReadTokens !== undefined
          ? { cacheReadTokens: runUsage.cacheReadTokens }
          : {}),
        completionTokens: runUsage.completionTokens,
        ...(preservedCost === undefined ? {} : { costUsd: preservedCost }),
        ...(unknownCostRounds > 0 ? { hasUnpricedUsage: true } : {}),
        model: runUsage.model,
        promptTokens: runUsage.promptTokens,
        provider: runUsage.provider,
        runId: activeRunId,
        spendProvenance,
      });
    } catch (error) {
      console.warn(`[usage] not recorded (${backgroundErrorName(error)})`);
    }
  };
  const excludedFileIdSet = new Set(chat.excludedFileIds ?? []);
  // The person's files are listed in the request (short ones whole) and
  // read through the files tools; they keep the run at their classification.
  const conversationFiles = isPrivate
    ? []
    : (
        await ctx.state.workspaceFileRuntime.manifest(resolvedConversationId)
      ).filter((file) => !excludedFileIdSet.has(file.fileId));
  timing.mark("files_listed");
  const attachedImages = isPrivate
    ? (chat.ephemeralAttachments ?? []).flatMap((block) => {
        if (
          typeof block.base64Data !== "string" ||
          block.base64Data.length === 0
        ) {
          return [];
        }
        const rawMediaType =
          block.mediaType === "image/jpg" ? "image/jpeg" : block.mediaType;
        if (
          rawMediaType !== "image/png" &&
          rawMediaType !== "image/jpeg" &&
          rawMediaType !== "image/webp"
        ) {
          return [];
        }
        const mediaType: "image/png" | "image/jpeg" | "image/webp" =
          rawMediaType;
        return [
          {
            classification: inputClassification.classification,
            dataUrl: `data:${mediaType};base64,${block.base64Data}`,
            displayName: block.fileName,
            fileId: block.ephemeralAttachmentId,
            mediaType,
          },
        ];
      })
    : ctx.state.workspaceFileRuntime
        .images(resolvedConversationId)
        .filter((image) => !excludedFileIdSet.has(image.fileId));
  const provisionalCodingActive =
    !isPrivate &&
    !options?.scheduledReadOnly &&
    Boolean(options?.approveWrite) &&
    Boolean(activeCodeWorkspace) &&
    (reviewOnly ||
      chat.intent === "work" ||
      chat.chatMode === "build" ||
      ctx.state.codingConversations.has(resolvedConversationId) ||
      isCodingRelatedPrompt(chat.prompt, activeCodeWorkspace?.name));
  const [
    projectInstructions,
    activeRemoteStatus,
    repoMapPromptBlock,
    isGitRepo,
  ] = isPrivate
    ? [undefined, undefined, "", false]
    : await Promise.all([
        rtLoadActiveProjectInstructions(ctx),
        provisionalCodingActive && activeCodeWorkspace
          ? rtPeekOrWarmCodeRemoteStatus(ctx, activeCodeWorkspace.id, 1_000)
          : Promise.resolve(undefined),
        provisionalCodingActive && activeCodeWorkspaceRoot
          ? getRepoMapPromptBlock(activeCodeWorkspaceRoot)
          : Promise.resolve(""),
        activeCodeWorkspaceRoot
          ? rtHostGitClient(ctx)
              .isGitRepository(activeCodeWorkspaceRoot)
              .catch(() => false)
          : Promise.resolve(false),
      ]);
  timing.mark("project_read");
  const slashExpansion =
    projectInstructions && projectInstructions.commands.length > 0
      ? expandSlashCommand(chat.prompt, projectInstructions.commands)
      : undefined;
  const projectDecisionsContext = isPrivate
    ? undefined
    : rtActiveProjectDecisionsContext(ctx);
  const projectContinuityContext =
    !isPrivate && ctx.state.projectId
      ? (() => {
          try {
            const sidebarChats =
              ctx.state.founderState.listSidebarConversations();
            const projectChats = sidebarChats
              .filter(
                (entry) =>
                  !entry.archived &&
                  entry.projectId === ctx.state.projectId &&
                  entry.conversationId !== resolvedConversationId,
              )
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .slice(0, 12);
            const authoritativeChats = [];
            const chatClassificationById = new Map<
              string,
              DataClassification
            >();
            for (const entry of projectChats) {
              try {
                const projected = ctx.state.founderState
                  .loadConversation(entry.conversationId)
                  .project(ctx.state.session.scope, entry.conversationId);
                const sensitivities = projected
                  .map((m) => m.message.sensitivity)
                  .filter((s): s is DataClassification => Boolean(s));
                if (sensitivities.length === 0) continue;
                const authClass = highestDataClassification(sensitivities);
                chatClassificationById.set(entry.conversationId, authClass);
                authoritativeChats.push({
                  ...entry,
                  classification: authClass,
                });
              } catch {
                // Fail closed: skip any chat whose sensitivity cannot be verified.
              }
            }
            const artifactClassificationById = new Map<
              string,
              DataClassification
            >();
            for (const [cid, cls] of chatClassificationById) {
              for (const run of ctx.state.founderState.listChatRuns(cid)) {
                for (const attempt of run.attempts) {
                  for (const locator of attempt.artifactLocators) {
                    const prev = artifactClassificationById.get(
                      locator.artifactId,
                    );
                    artifactClassificationById.set(
                      locator.artifactId,
                      prev ? highestDataClassification([prev, cls]) : cls,
                    );
                  }
                }
              }
            }
            const artifacts = listProjectArtifacts(ctx, ctx.state.projectId);
            const authoritativeArtifacts = artifacts.flatMap((art) => {
              const cls = artifactClassificationById.get(art.artifactId);
              if (!cls) return [];
              return [
                {
                  artifactId: art.artifactId,
                  classification: cls,
                  kind: art.format,
                  title: art.title,
                  updatedAt: art.createdAt,
                },
              ];
            });
            return buildProjectContinuityContextV1({
              currentConversationId: resolvedConversationId,
              maxClassification: "internal",
              projectId: ctx.state.projectId,
              prompt: chat.prompt,
              ...(ctx.state.resolveProjectName?.(ctx.state.projectId)
                ? {
                    projectName: ctx.state.resolveProjectName(
                      ctx.state.projectId,
                    ),
                  }
                : {}),
              recentArtifacts: authoritativeArtifacts,
              recentChats: authoritativeChats,
            });
          } catch {
            return undefined;
          }
        })()
      : undefined;
  const runClassification = highestDataClassification([
    inputClassification.classification,
    ...(slashExpansion
      ? [classifyUserPrompt(slashExpansion.expandedPrompt).classification]
      : []),
    ...conversationFiles.map((file) => file.classification),
  ]);
  turnState.observedClassification = runClassification;
  const precomputedRecentTurnMessages: readonly (ToolProfileRecentMessageV1 & {
    readonly sensitivity?: DataClassification;
  })[] = (() => {
    if (isPrivate) {
      const turns =
        privacyMode === "incognito"
          ? (ctx.state.incognitoSessions.get(resolvedConversationId)?.turns ??
            [])
          : (ctx.state.privateVault?.getConversation(resolvedConversationId)
              ?.messages ?? []);
      return turns.slice(-6).map((turn) => ({
        content:
          turn.role === "assistant"
            ? stripInlineDataImagesFromText(turn.content)
            : turn.content,
        role: turn.role,
        ...(turn.sensitivity ? { sensitivity: turn.sensitivity } : {}),
      }));
    }
    try {
      const projected = ctx.state.contextEngine.conversationPath(
        ctx.state.founderState
          .loadConversation(resolvedConversationId)
          .project(ctx.state.session.scope, resolvedConversationId),
      );
      const currentUserEventId = options?.execution?.userEventId;
      return projected
        .filter(
          (entry) =>
            entry.eventId !== currentUserEventId &&
            (entry.message.role === "user" ||
              entry.message.role === "assistant"),
        )
        .slice(-6)
        .map((entry) => ({
          content:
            entry.message.role === "assistant"
              ? stripInlineDataImagesFromText(entry.message.content)
              : entry.message.content,
          role: entry.message.role as "assistant" | "user",
          ...(entry.message.sensitivity
            ? { sensitivity: entry.message.sensitivity }
            : {}),
        }));
    } catch {
      return [];
    }
  })();

  const workforcePolicy = ctx.state.founderState.loadWorkforcePolicy();
  const attachmentExtensions = [
    ...conversationFiles.map((file) => extname(file.displayName)),
    ...attachedImages.map((image) => extname(image.displayName)),
  ].filter((ext) => ext.length > 0);
  const canUseOpenRouterForChat =
    !chat.routeId ||
    chat.routeId === "auto" ||
    chat.routeId.startsWith("auto:") ||
    chat.routeId === "openrouter";
  const backgroundClassifierProviders =
    !isPrivate &&
    runClassification !== "restricted" &&
    !options?.scheduledReadOnly
      ? (
          await rtConfiguredProviders(ctx, {
            waitForOpenRouter: canUseOpenRouterForChat,
          })
        ).filter(
          (definition) =>
            !isLocalCliProviderId(definition.id) &&
            definition.manualOnly !== true,
        )
      : [];
  timing.mark("providers_loaded");
  const confidentialCloudAllowed = backgroundClassifierProviders.some(
    (definition) =>
      definition.policy.dataPolicy.allowedClassifications.includes(
        "confidential",
      ),
  );
  const explicitRouteWalletHint =
    chat.routeId && chat.routeId !== "auto" && !chat.routeId.startsWith("auto:")
      ? chat.routeId === "ollama"
        ? ("local" as const)
        : isSubscriptionBackedCliProvider(chat.routeId)
          ? ("subscription" as const)
          : ("api" as const)
      : chat.routeId === "auto:local"
        ? ("local" as const)
        : undefined;

  const isAutoChatRequest =
    !requestedChat.chatMode || requestedChat.chatMode === "auto";
  const explicitOrchestratePrompt = ORCHESTRATE_REQUEST.test(
    stripAutoModeLeadIn(slashExpansion?.expandedPrompt ?? chat.prompt),
  );
  const initialRouteDecision: TaskRouteDecisionV1 = await resolveTaskRouteV1(
    {
      prompt: slashExpansion?.expandedPrompt ?? chat.prompt,
      requestedMode: isAutoChatRequest
        ? "auto"
        : reviewOnly
          ? "ask"
          : requestedChat.chatMode,
      dataClassification: runClassification,
      privacyMode,
      readOnlyReviewTurn: reviewOnly,
      scheduledReadOnly: options?.scheduledReadOnly === true,
      recentMessages: precomputedRecentTurnMessages,
      codingSessionActive: provisionalCodingActive,
      attachmentCount: conversationFiles.length + attachedImages.length,
      attachmentExtensions,
      hasProjectFolder: Boolean(activeCodeWorkspace),
      isGitRepo,
      parallelExecutionAllowed: workforcePolicy.parallelExecution,
      // Auto mode stays inside the proven single-agent tool loop unless the
      // owner explicitly asks for multi-agent Orchestrate.
      allowNonGitOrchestration:
        requestedChat.chatMode === "orchestrate" || explicitOrchestratePrompt,
      ...(explicitRouteWalletHint
        ? { walletHint: explicitRouteWalletHint }
        : {}),
    },
    {
      confidentialCloudAllowed,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );

  // In Auto mode, keep everyday work inside the single-agent tool loop
  // (matching OpenCode/Cline/Goose) unless the owner explicitly asked to
  // orchestrate a parallel team.
  const autoKeepsSingleLoop =
    isAutoChatRequest &&
    initialRouteDecision.resolvedMode === "orchestrate" &&
    !explicitOrchestratePrompt;
  // The non-Git team has live web research and verified document deliverable
  // authoring, but cannot edit repository code, run shell commands, or apply
  // interactive single-file edits. Keep code/file edits and interactive
  // single-file edits on one tool-capable agent.
  const changesNeedTools =
    initialRouteDecision.resolvedMode === "orchestrate" &&
    !initialRouteDecision.readOnlyCeiling &&
    shouldUseNonGitOrchestrator(initialRouteDecision, isGitRepo) &&
    turnWantsChanges({
      domain: initialRouteDecision.domain,
      prompt: chat.prompt,
      recentMessages: precomputedRecentTurnMessages,
      requestedMode: requestedChat.chatMode,
      codingSessionActive: provisionalCodingActive,
    });
  const routeDecision: TaskRouteDecisionV1 = autoKeepsSingleLoop
    ? {
        ...initialRouteDecision,
        resolvedMode: activeCodeWorkspace ? "build" : "ask",
        topology: "direct",
        reason:
          "Handled directly in the unified single-agent tool loop without surprise multi-agent orchestration.",
      }
    : changesNeedTools
      ? activeCodeWorkspace
        ? {
            ...initialRouteDecision,
            resolvedMode: "build",
            topology: "direct",
            reason:
              "This makes changes in a folder that is not a Git repository, so one agent with tools does it.",
          }
        : {
            ...initialRouteDecision,
            resolvedMode: "ask",
            topology: "direct",
            reason:
              "Interactive file or document edits require an agent with tools rather than the parallel team, so one agent handles it directly.",
          }
      : initialRouteDecision;
  const googleSafeChatMode: FounderChatModeV1 =
    routeDecision.resolvedMode === "orchestrate" &&
    (persistedGoogleIsolated || googleWorkspaceRoutingRequired)
      ? activeCodeWorkspace
        ? "build"
        : "ask"
      : routeDecision.resolvedMode;
  const resolvedChatMode: FounderChatModeV1 = googleSafeChatMode;
  const resolvedChat: FounderChatInput = {
    ...chat,
    chatMode: resolvedChatMode,
  };

  timing.mark("mode_chosen");
  if (resolvedChatMode === "orchestrate") {
    timing.finish();
    if (shouldUseNonGitOrchestrator(routeDecision, isGitRepo)) {
      yield* rtStreamNonGitOrchestrateChat(ctx, {
        chat: resolvedChat,
        recentMessages: precomputedRecentTurnMessages,
        conversationId: resolvedConversationId,
        inputClassification: runClassification,
        isPrivate,
        options,
        requestId,
        streamAdapterFor,
        taskId,
        routeDecision,
      });
      return;
    }
    yield* rtStreamOrchestrateChat(ctx, {
      activeCodeWorkspace,
      chat: resolvedChat,
      conversationId: resolvedConversationId,
      inputClassification: runClassification,
      isPrivate,
      options,
      requestId,
      streamAdapterFor,
      taskId,
      routeDecision,
    });
    return;
  }

  const codingSessionActive =
    !isPrivate &&
    !options?.scheduledReadOnly &&
    Boolean(options?.approveWrite) &&
    Boolean(activeCodeWorkspace) &&
    (reviewOnly ||
      resolvedChatMode === "build" ||
      routeDecision.domain === "coding" ||
      ctx.state.codingConversations.has(resolvedConversationId));
  if (codingSessionActive) {
    ctx.state.codingConversations.add(resolvedConversationId);
  }
  const precomputedChatMode: FounderChatModeV1 = resolvedChatMode;
  const turnIntent = analyzeConversationTurnIntent({
    codingSessionActive,
    prompt: chat.prompt,
    recentMessages: precomputedRecentTurnMessages,
  });
  // Using an app on this computer is multi-step tool work: keep it off the
  // smallest, fastest models.
  const precomputedHeavyWorkflow =
    codingSessionActive ||
    turnIntent.hasCodingIntent ||
    turnIntent.hasDocumentIntent ||
    turnIntent.hasFileWriteIntent ||
    conversationWantsComputerControl(
      chat.prompt,
      precomputedRecentTurnMessages,
    );
  const precomputedRouteHint = await rtPeekToolProfileRouteHint(
    ctx,
    chat,
    runClassification,
    privacyMode === "incognito" && chat.incognitoLocalOnly === true,
    codingSessionActive,
    attachedImages.length > 0,
    Boolean(activeCodeWorkspace),
    options?.scheduledReadOnly === true,
    precomputedRecentTurnMessages,
    precomputedHeavyWorkflow,
    resolvedConversationId,
  );
  const targetingLocalModel =
    chat.routeId === "ollama" || precomputedRouteHint.isLocalModel === true;
  const codingLoopBudgetActive =
    codingSessionActive &&
    !reviewOnly &&
    resolvedChatMode !== "ask" &&
    resolvedChatMode !== "plan";
  const loopLimits = await rtChatLoopLimits(
    ctx,
    codingLoopBudgetActive,
    targetingLocalModel,
  );
  timing.mark("limits_loaded");
  const runDeadlineMs =
    Number.isFinite(loopLimits.maxWallClockMs) && loopLimits.maxWallClockMs > 0
      ? Date.now() + loopLimits.maxWallClockMs
      : undefined;
  const commandOutputBuffer = new CommandOutputBufferStoreV1();
  const codingVerificationTrackerRef: {
    current: CodingVerificationTracker | undefined;
  } = { current: undefined };
  const ephemeralPersistence = isPrivate
    ? createEphemeralLoopPersistence({
        conversationId: resolvedConversationId,
        ConversationEventStore: ctx.state.contextEngine.ConversationEventStore,
        execution: options?.execution,
        inputClassification: inputClassification.classification,
        limits: loopLimits,
        nowIso: new Date(ctx.state.now()).toISOString(),
        priorMessages: (privacyMode === "incognito"
          ? (ctx.state.incognitoSessions.get(resolvedConversationId)?.turns ??
            [])
          : (ctx.state.privateVault?.getConversation(resolvedConversationId)
              ?.messages ?? [])
        ).map((turn) => ({
          ...turn,
          content:
            turn.role === "assistant"
              ? stripInlineDataImagesFromText(turn.content)
              : turn.content,
        })),
        prompt: chat.prompt,
        scope: ctx.state.session.scope,
      })
    : undefined;
  const taskEvents = ephemeralPersistence
    ? ephemeralPersistence.taskEvents
    : new ctx.state.TransactionalTaskEventStoreV2(ctx.state.localState);
  const loopRunStore = ephemeralPersistence
    ? ephemeralPersistence.runStore
    : new ctx.state.ChatLoopRunStoreV1(ctx.state.localState, loopLimits);
  if (!isPrivate) {
    rtReconcileOrphanedLoopRuns(
      ctx,
      resolvedConversationId,
      "orphaned_run_recovered",
    );
  }
  timing.mark("older_runs_checked");
  const maxResultBytes = loopRunStore.limits.maxResultBytesPerCall;
  const hasConfidentialNonImageFile = conversationFiles.some(
    (file) =>
      file.classification === "confidential" ||
      file.classification === "restricted",
  );
  const effectiveImageClassification = highestDataClassification([
    runClassification,
    ...attachedImages.map((image) => image.classification),
  ]);
  const allowPublicWebForAttachedImage =
    attachedImages.length > 0 &&
    effectiveImageClassification === "confidential" &&
    !hasConfidentialNonImageFile &&
    inputClassification.classification !== "confidential" &&
    inputClassification.classification !== "restricted" &&
    !isPrivate &&
    !persistedGoogleIsolated &&
    !googleWorkspaceRoutingRequired;
  const webSession =
    persistedGoogleIsolated ||
    privacyMode === "vault" ||
    (privacyMode === "incognito" && chat.incognitoLocalOnly === true)
      ? undefined
      : rtWebResearchSession(
          ctx,
          chat,
          runClassification,
          requestId,
          taskId,
          options?.confirmWebQuery,
          options?.allowAutomaticWebSearch === true,
          codingSessionActive || allowPublicWebForAttachedImage,
          options?.scheduledReadOnly !== true,
          { isCodingSession: codingSessionActive },
        );
  const earlierToolNames = ctx.state.founderState
    .listChatRuns(resolvedConversationId)
    .flatMap(
      (run) =>
        ctx.state.founderState.loadChatRunMetadata(run.runId)?.toolSteps ?? [],
    )
    .map((step) => step.name);
  nativeWebSearchTurnAllowed = () =>
    turnAllowsNativeWebSearch({
      attachmentCount: conversationFiles.length + attachedImages.length,
      codingSessionActive,
      earlierToolNames,
      googleWorkspaceIsolated: turnState.googleWorkspaceIsolated === true,
      ...(chat.intent ? { intent: chat.intent } : {}),
      isPrivate,
      webAllowedWithoutAsking:
        webSession?.isActive() === true && webSession.hasInitialConsent(),
    });
  // Tools are offered only when a tool-capable route exists for this data;
  // otherwise the request is an ordinary answer.
  const rawToolsAvailable = await rtRouteExists(ctx, chat, runClassification, {
    jsonSchema: true,
    toolCalling: true,
  });
  timing.mark("tools_allowed");
  // Images go to the model only when a route that can see them exists.
  // Never silently strip an attached image — fall back from tools+vision to
  // vision-only if needed, or raise a clear actionable error.
  let effectiveToolsAvailable = rawToolsAvailable;
  let imagesVisible = false;
  if (attachedImages.length > 0) {
    const imageClassification = highestDataClassification([
      runClassification,
      ...attachedImages.map((image) => image.classification),
    ]);
    const visionWithTools =
      rawToolsAvailable &&
      (await rtRouteExists(ctx, chat, imageClassification, {
        jsonSchema: true,
        toolCalling: true,
        vision: true,
      }));
    if (visionWithTools) {
      imagesVisible = true;
    } else {
      const visionOnly = await rtRouteExists(ctx, chat, imageClassification, {
        vision: true,
      });
      if (visionOnly) {
        imagesVisible = true;
        effectiveToolsAvailable = false;
      } else {
        const visionIfNotConfidential = await rtRouteExists(
          ctx,
          chat,
          "internal",
          { vision: true },
        );
        if (visionIfNotConfidential) {
          throw new TypeError(
            "Your picture was added, but no model that can see pictures may see private files yet. Allow one in Settings → Models & Keys, or switch to a local model that can see pictures.",
          );
        }
        if (
          chat.routeId &&
          chat.routeId !== "auto" &&
          !chat.routeId.startsWith("auto:")
        ) {
          throw new TypeError(
            "Your image uploaded, but the selected model does not support viewing images. Switch to Auto or pick a vision-capable model.",
          );
        }
        throw new TypeError(
          "Your picture was added, but none of your models can see pictures. Add one that can in Settings → Models & Keys.",
        );
      }
    }
  }
  // Only a new, standalone task on a known clean, owner-granted revision
  // can supply a matched observation. Never replay the task or send it elsewhere.
  const trialRevision =
    codingSessionActive &&
    activeCodeWorkspace &&
    !reviewOnly &&
    precomputedChatMode === "build" &&
    precomputedRecentTurnMessages.length === 0 &&
    !slashExpansion &&
    !conversationFiles.length &&
    !attachedImages.length &&
    runClassification !== "restricted" &&
    !options?.tools?.length
      ? await rtCodeWorkspaces(ctx)
          .cleanHostRevision(activeCodeWorkspace.id)
          .catch(() => undefined)
      : undefined;
  timing.mark("folder_checked");
  const isLeanLocalAsk =
    (chat.chatMode === "ask" || routeDecision.readOnlyCeiling === true) &&
    precomputedChatMode === "ask" &&
    !reviewOnly &&
    targetingLocalModel &&
    !codingSessionActive &&
    attachedImages.length === 0 &&
    conversationFiles.length === 0 &&
    !slashExpansion &&
    !(options?.tools && options.tools.length > 0) &&
    !hasExplicitToolOrActionCue(chat.prompt, turnIntent);
  const toolsAvailable = isLeanLocalAsk ? false : effectiveToolsAvailable;
  const declinedToolCallIds = new Set<string>();
  // Set once the reply stream exists; a step cannot run before then.
  let reportToolDraft: (draft: {
    readonly characters: number;
    readonly name?: string;
  }) => void = () => undefined;
  let reportStepDetail: (toolCallId: string, detail: string) => void = () =>
    undefined;
  const onWriteDeclined = (request: ToolWriteRequestV1) => {
    declinedToolCallIds.add(request.toolCallId);
  };
  const conversationId = resolvedConversationId;
  const capturedMemorySaved: FounderStateModule.PersistedMemorySavedV1[] = [];
  const capturedMemoryUsed: FounderStateModule.PersistedMemoryUsedV1[] = [];
  const capturedRichCards: ValidatedRichCardV1[] = [];
  const capturedWebSearchEvidence: PlaceGalleryWebEvidenceV1[] = [];
  let placeGalleryPromise: Promise<ValidatedRichCardV1 | undefined> | undefined;
  let townPlacesPromise:
    | Promise<{
        readonly first: NearbyPlacesV1 | undefined;
        readonly settlements: readonly string[];
        readonly subject: TownSubjectV1;
      }>
    | undefined;
  // Photos and weather go on screen the moment they are ready, not once the
  // whole answer has been written.
  const pendingEarlyCards: string[] = [];
  let showEarlyCard: (blockText: string) => void = (blockText) => {
    pendingEarlyCards.push(blockText);
  };
  const captureRichCard = (card: ValidatedRichCardV1) => {
    if (
      capturedRichCards.some(
        (existing) =>
          existing.dedupeKey === card.dedupeKey ||
          (card.kind === "teyrin-gallery" && existing.kind === card.kind),
      )
    ) {
      return;
    }
    capturedRichCards.push(card);
    if (card.kind !== "teyrin-map") showEarlyCard(card.blockText);
  };
  const lookupOptions = options?.signal ? { signal: options.signal } : {};
  const answerCardPhotoCache = new Map<
    string,
    ReturnType<typeof fetchPublicGeneralCardPhotoV1>
  >();
  const lookupAnswerCardPhoto = (query: string) => {
    const key = query.trim().toLowerCase();
    const pending =
      answerCardPhotoCache.get(key) ??
      fetchPublicGeneralCardPhotoV1(query, {
        ...lookupOptions,
        signal: lookupOptions.signal
          ? AbortSignal.any([lookupOptions.signal, AbortSignal.timeout(1_500)])
          : AbortSignal.timeout(1_500),
      }).catch(() => undefined);
    answerCardPhotoCache.set(key, pending);
    return pending;
  };
  const allowAnswerCardPhotos =
    !isPrivate &&
    !codingSessionActive &&
    !activeCodeWorkspace &&
    !turnState.googleWorkspaceIsolated;
  const startPlaceGalleryForSubject = (
    subject: string | Promise<string | undefined>,
    language = "en",
  ) => {
    if (placeGalleryPromise) return;
    placeGalleryPromise = Promise.resolve(subject)
      .then((name) =>
        name
          ? fetchPublicPlaceGalleryV1(name, { ...lookupOptions, language })
          : undefined,
      )
      .catch(() => undefined);
    void placeGalleryPromise.then((card) => {
      if (card) captureRichCard(card);
    });
  };
  const maybeStartPlaceGalleryLookup = () => {
    if (placeGalleryPromise) return;
    if (
      isPrivate ||
      codingSessionActive ||
      Boolean(activeCodeWorkspace) ||
      turnState.googleWorkspaceIsolated
    ) {
      return;
    }
    const personalKind = classifyPersonalChatContextV1(
      chat.prompt,
      precomputedRecentTurnMessages,
      {
        activeCodeWorkspace: Boolean(activeCodeWorkspace),
        codingSessionActive,
        hasAttachedImages: attachedImages.length > 0,
      },
    );
    // The subject of a supplied image may differ from a place mentioned
    // incidentally in the text. Don't guess it before reading the image.
    if (attachedImages.length > 0) return;
    const town = extractTownSubjectV1(chat.prompt);
    // The checks above only read English.
    const inAnotherLanguage = town !== undefined && town.language !== "en";
    if (personalKind !== "everyday_life" && !inAnotherLanguage) return;
    const subject =
      extractPlaceGallerySubjectV1({
        prompt: chat.prompt,
        webSearchEvidence: capturedWebSearchEvidence,
      }) ?? (town?.region ? `${town.town}, ${town.region}` : town?.town);
    if (
      !subject ||
      QUICK_CANDIDATE_HARD_REJECT_RE.test(subject) ||
      isPossessivePersonalNameWithoutPublicVenueV1(chat.prompt, subject)
    ) {
      return;
    }
    if (town && inAnotherLanguage) {
      // Make sure it is a town before showing pictures of it.
      const settlements = findSettlementsV1(town, lookupOptions);
      startPlaceGalleryForSubject(
        settlements.then(([first]) => first),
        town.language,
      );
      townPlacesPromise ??= lookUpTown(town, settlements);
      return;
    }
    startPlaceGalleryForSubject(subject);
    if (town) {
      // Photos first: the map is only needed once the answer is written.
      townPlacesPromise ??= Promise.resolve(placeGalleryPromise).then(() =>
        lookUpTown(town, findSettlementsV1(town, lookupOptions)),
      );
    }
  };
  const lookUpTown = async (
    subject: TownSubjectV1,
    looking: Promise<readonly string[]>,
  ) => {
    const settlements = await looking;
    return {
      first: settlements[0]
        ? await fetchNearbyPlacesV1(
            settlements[0],
            subject.language,
            subject.town,
            lookupOptions,
          )
        : undefined,
      settlements,
      subject,
    };
  };
  turnState.hasSeenUntrustedToolOutput =
    conversationFiles.length > 0 || attachedImages.length > 0;
  const pendingMemoryEvents: {
    readonly memorySaved?: readonly FounderStateModule.PersistedMemorySavedV1[];
    readonly memoryUsed?: readonly FounderStateModule.PersistedMemoryUsedV1[];
  }[] = [];
  const memoryEventSink: {
    push?: (payload: {
      readonly memorySaved?: readonly FounderStateModule.PersistedMemorySavedV1[];
      readonly memoryUsed?: readonly FounderStateModule.PersistedMemoryUsedV1[];
    }) => void;
  } = {};
  const emitMemoryTelemetry = (payload: {
    readonly memorySaved?: readonly FounderStateModule.PersistedMemorySavedV1[];
    readonly memoryUsed?: readonly FounderStateModule.PersistedMemoryUsedV1[];
  }) => {
    if (memoryEventSink.push) {
      memoryEventSink.push(payload);
    } else {
      pendingMemoryEvents.push(payload);
    }
  };
  if (options?.execution?.runId && !effectiveExcludeMemory) {
    const preSaved = ctx.state.pendingRunMemorySaved.get(
      options.execution.runId,
    );
    if (preSaved && preSaved.length > 0) {
      ctx.state.pendingRunMemorySaved.delete(options.execution.runId);
      capturedMemorySaved.push(...preSaved);
      emitMemoryTelemetry({ memorySaved: preSaved });
    }
  }
  const didPriorConversationUseStrongerModel = (
    targetProviderId?: string,
    permittedModels?: readonly string[],
  ): boolean => {
    if (hasComplexPriorUserTurnV1(precomputedRecentTurnMessages)) {
      return true;
    }
    if (isPrivate) return false;
    try {
      const priorRuns = ctx.state.founderState.listChatRuns(
        resolvedConversationId,
      );
      const lastCompleted = [...priorRuns]
        .reverse()
        .find((run) => run.status === "completed");
      if (!lastCompleted) return false;
      const prevRoute = ctx.state.founderState.loadChatRunMetadata?.(
        lastCompleted.runId,
      )?.route;
      if (!prevRoute?.providerId || !prevRoute.model) return false;
      if (
        targetProviderId &&
        targetProviderId !== "auto" &&
        !targetProviderId.startsWith("auto:") &&
        prevRoute.providerId !== targetProviderId
      ) {
        return false;
      }
      if (
        !isLocalCliProviderId(prevRoute.providerId) ||
        !isSubscriptionBackedCliProvider(prevRoute.providerId)
      ) {
        return false;
      }
      const fastModel = localCliFastModelFor(
        prevRoute.providerId,
        permittedModels,
      );
      if (isFastTierModelV1(prevRoute.providerId, prevRoute.model)) {
        return false;
      }
      return Boolean(fastModel && prevRoute.model !== fastModel);
    } catch {
      return false;
    }
  };
  const priorTurnUsedStrongerModel = didPriorConversationUseStrongerModel(
    requestedChat.routeId,
  );
  // Start Wikimedia place photos proactively when the user's own prompt already
  // names a confirmed public landmark (never private names/addresses).
  maybeStartPlaceGalleryLookup();

  // Fast path for quick everyday public factual/outing questions (e.g.
  // "Can dogs go to Alnwick castle"): run 1-2 focused public searches +
  // Wikimedia place photo lookup IN PARALLEL before the first AI call, then
  // answer in ONE fast AI call with tools omitted (falling back cleanly to the
  // normal tool loop if any key fact is missing or web search fails).
  const activePresetForPrefetch = ctx.state.founderState.loadRoutingPreset?.();
  const quickPrefetchAutoQuickEligible = isAutoQuickGeneralChatV1({
    ...(activePresetForPrefetch
      ? { activeRoutingPreset: activePresetForPrefetch }
      : {}),
    attachedImagesCount: attachedImages.length,
    codingSessionActive,
    conversationFilesCount: conversationFiles.length,
    effectiveChatMode: precomputedChatMode,
    heavyWorkflow: precomputedHeavyWorkflow,
    ...(chat.intent ? { intent: chat.intent } : {}),
    ...(chat.pace ? { pace: chat.pace } : {}),
    priorTurns: precomputedRecentTurnMessages,
    priorTurnUsedStrongerModel,
    prompt: chat.prompt,
    reviewOnly,
  });
  const confirmedConversationPlaces =
    extractConfirmedPublicPlacesFromRecentMessagesV1(
      precomputedRecentTurnMessages,
    );
  const prefetchGuardInput = {
    attachedImagesCount: attachedImages.length,
    classification: runClassification,
    codingSessionActive,
    ...(confirmedConversationPlaces.length > 0
      ? { confirmedConversationPlaces }
      : {}),
    conversationFilesCount: conversationFiles.length,
    effectiveChatMode: precomputedChatMode,
    googleWorkspaceIsolated:
      persistedGoogleIsolated ||
      googleWorkspaceRoutingRequired ||
      turnState.googleWorkspaceIsolated === true,
    hasActiveCodeWorkspace: Boolean(activeCodeWorkspace),
    hasExtraTools: Boolean(options?.tools && options.tools.length > 0),
    hasSlashExpansion: Boolean(slashExpansion),
    heavyWorkflow: precomputedHeavyWorkflow,
    ...(chat.intent ? { intent: chat.intent } : {}),
    isPrivate,
    ...(chat.pace ? { pace: chat.pace } : {}),
    prompt: chat.prompt,
    reviewOnly,
    scheduledReadOnly: options?.scheduledReadOnly === true,
  };
  const quickWeatherPlan =
    quickPrefetchAutoQuickEligible &&
    toolsAvailable &&
    webSession &&
    webSession.hasInitialConsent()
      ? planQuickWeatherFastPathV1(prefetchGuardInput)
      : undefined;
  // An account that searches for itself decides what to look up; guessing a
  // search for it first only adds a wait.
  const accountSearchesForItself =
    accountHasNativeWebSearch(precomputedRouteHint.providerId) &&
    nativeWebSearchTurnAllowed();
  const quickPrefetchPlan =
    !quickWeatherPlan &&
    !accountSearchesForItself &&
    quickPrefetchAutoQuickEligible &&
    toolsAvailable &&
    webSession &&
    webSession.hasInitialConsent() &&
    webSession.hasRemainingSearches()
      ? planQuickEverydayPublicPrefetchV1(prefetchGuardInput)
      : undefined;
  const ambiguousClarification =
    !quickWeatherPlan &&
    !quickPrefetchPlan &&
    !isPrivate &&
    !codingSessionActive &&
    !activeCodeWorkspace &&
    attachedImages.length === 0 &&
    conversationFiles.length === 0 &&
    precomputedChatMode !== "plan" &&
    precomputedChatMode !== "build"
      ? detectAmbiguousShopOrPersonVenueClarificationV1(chat.prompt, {
          ...(confirmedConversationPlaces.length > 0
            ? { confirmedConversationPlaces }
            : {}),
        })
      : undefined;
  const weatherThresholdFollowUp =
    !quickWeatherPlan &&
    !quickPrefetchPlan &&
    !ambiguousClarification &&
    quickPrefetchAutoQuickEligible &&
    !isPrivate &&
    !codingSessionActive &&
    !activeCodeWorkspace &&
    attachedImages.length === 0 &&
    conversationFiles.length === 0 &&
    isWeatherThresholdFollowUpV1(chat.prompt, precomputedRecentTurnMessages);

  let prefetchedPublicContextMessage:
    BoundedChatLoopContextMessageV1 | undefined;
  let useQuickEverydayFastPath = false;
  if (ambiguousClarification) {
    // P0 Fix 1: Ask for branch/town clarification locally with ZERO outbound
    // web search, geocoding, or gallery requests so personal names joined to
    // shops or bare ambiguous chain brands never leave the device.
    useQuickEverydayFastPath = true;
    const clarificationText =
      ambiguousClarification.kind === "person_with_venue"
        ? "Do not run any web search, weather lookup, or location lookup for this question because it links a person or personal phrase to a shop or venue. Politely ask the user which specific town or branch they want you to check, without repeating any personal name as a place."
        : `Do not run any web search, weather lookup, or location lookup for this question because "${ambiguousClarification.chainName ?? "this chain"}" has many branches. Politely ask the user which town or branch they mean before checking hours, weather, or visitor details.`;
    prefetchedPublicContextMessage = {
      classification: "public",
      message: {
        content: [
          {
            text: clarificationText,
            type: "text",
          },
        ],
        id: `clarify_venue_${createHash("sha256")
          .update(requestId, "utf8")
          .digest("hex")
          .slice(0, 20)}`,
        role: "user",
        sourceTrust: "user",
      },
    };
  } else if (weatherThresholdFollowUp) {
    useQuickEverydayFastPath = true;
    const dateLine = formatExplicitTodayTomorrowGroundingV1(nowMs())
      .replace(/^Today is /u, "Today: ")
      .replace(/\. Tomorrow is /u, ". Tomorrow: ");
    prefetchedPublicContextMessage = {
      classification: "public",
      message: {
        content: [
          {
            text: [
              dateLine,
              "The venue, date, and weather context are already established in the preceding conversation above.",
              "Keep the exact same venue and day without running another full web search. Answer directly for heavy/pouring rain: clearly recommend whether to switch to a sheltered/indoor option suitable for the stated context (such as a dog or children — verify from the established evidence that dogs are allowed inside the café before suggesting indoor café seating as the rainy fallback, and do not recommend a specific entry hour unless confirmed open) or skip the visit, and give one practical fallback.",
            ].join("\n"),
            type: "text",
          },
        ],
        id: `followup_weather_threshold_${createHash("sha256")
          .update(requestId, "utf8")
          .digest("hex")
          .slice(0, 20)}`,
        role: "user",
        sourceTrust: "user",
      },
    };
  } else if (quickWeatherPlan) {
    const weatherSignal = options?.signal
      ? AbortSignal.any([
          options.signal,
          AbortSignal.timeout(QUICK_PREFETCH_TIMEOUT_MS),
        ])
      : AbortSignal.timeout(QUICK_PREFETCH_TIMEOUT_MS);
    const weatherStarted = nowMs();
    try {
      const regionalPreferences =
        ctx.state.founderState.loadRegionalPreferences?.();
      const [weatherTool] = buildWeatherTools(
        regionalPreferences ? { regionalPreferences } : undefined,
      );
      const weatherResult = weatherTool
        ? await weatherTool.execute(
            {
              day: quickWeatherPlan.day,
              location: quickWeatherPlan.location,
              ...(quickWeatherPlan.period
                ? { period: quickWeatherPlan.period }
                : {}),
              rejectForeignOnlyIfUnspecified: true,
              requireExactNameMatch: true,
            },
            weatherSignal,
          )
        : undefined;
      timing.recordTool?.(
        "weather.forecast",
        Math.max(0, nowMs() - weatherStarted),
        weatherResult?.status === "success" ? "ok" : "error",
      );
      if (weatherResult?.status === "success") {
        const weatherCards = extractValidatedRichCardsFromToolOutput(
          weatherResult.content,
        );
        for (const card of weatherCards) {
          captureRichCard(card);
        }
        const plainWeatherSummary = weatherResult.content
          .replace(/```teyrin-weather[\s\S]*?```/gu, "")
          .trim();
        useQuickEverydayFastPath = true;
        prefetchedPublicContextMessage = {
          classification: "public",
          message: {
            content: [
              {
                text: [
                  "[Live weather forecast already gathered via Open-Meteo for this question.]",
                  "Answer directly and warmly in plain English using this forecast. Teyrin automatically displays the visual Weather Forecast Card from this result — do NOT hand-type raw JSON.",
                  "",
                  plainWeatherSummary,
                ].join("\n"),
                type: "text",
              },
            ],
            id: `prefetched_weather_${createHash("sha256")
              .update(requestId, "utf8")
              .digest("hex")
              .slice(0, 20)}`,
            role: "user",
            sourceTrust: "external",
          },
        };
      }
    } catch {
      timing.recordTool?.(
        "weather.forecast",
        Math.max(0, nowMs() - weatherStarted),
        "error",
      );
    }
  } else if (quickPrefetchPlan && webSession) {
    if (quickPrefetchPlan.placeSubject) {
      startPlaceGalleryForSubject(quickPrefetchPlan.placeSubject);
    }
    const prefetchSignal = options?.signal
      ? AbortSignal.any([
          options.signal,
          AbortSignal.timeout(QUICK_PREFETCH_TIMEOUT_MS),
        ])
      : AbortSignal.timeout(QUICK_PREFETCH_TIMEOUT_MS);
    const weatherLookup = quickPrefetchPlan.weatherLookup;
    const [weatherOutcome, searchOutcomes] = await Promise.all([
      weatherLookup
        ? (async () => {
            const weatherStarted = nowMs();
            try {
              const regionalPreferences =
                ctx.state.founderState.loadRegionalPreferences?.();
              const [weatherTool] = buildWeatherTools(
                regionalPreferences ? { regionalPreferences } : undefined,
              );
              const res = weatherTool
                ? await weatherTool.execute(
                    {
                      day: weatherLookup.day,
                      location: weatherLookup.location,
                      rejectForeignOnlyIfUnspecified: true,
                      requireExactNameMatch: true,
                    },
                    prefetchSignal,
                  )
                : undefined;
              timing.recordTool?.(
                "weather.forecast",
                Math.max(0, nowMs() - weatherStarted),
                res?.status === "success" ? "ok" : "error",
              );
              return res;
            } catch {
              timing.recordTool?.(
                "weather.forecast",
                Math.max(0, nowMs() - weatherStarted),
                "error",
              );
              return undefined;
            }
          })()
        : Promise.resolve(undefined),
      Promise.all(
        quickPrefetchPlan.queries.map(async (query, idx) => {
          const started = nowMs();
          const callId = `prefetch_web_${idx + 1}_${requestId.replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 24)}`;
          recordWebSearchToolRoundV1(webSession, callId, 0);
          try {
            const result = await webSession.search({ query }, prefetchSignal, {
              currentClassification: "public",
              toolCallId: callId,
            });
            timing.recordTool?.(
              "web.search",
              Math.max(0, nowMs() - started),
              result.status === "error" ? "error" : "ok",
            );
            return { callId, query, result };
          } catch {
            timing.recordTool?.(
              "web.search",
              Math.max(0, nowMs() - started),
              "error",
            );
            return undefined;
          }
        }),
      ),
    ]);

    let plainWeatherSummary: string | undefined;
    let weatherHourlySlots: {
      readonly hour: number;
      readonly rainPct: number;
    }[] = [];
    if (weatherOutcome?.status === "success") {
      const weatherCards = extractValidatedRichCardsFromToolOutput(
        weatherOutcome.content,
      );
      for (const card of weatherCards) {
        captureRichCard(card);
        if (card.kind === "teyrin-weather" && weatherHourlySlots.length === 0) {
          weatherHourlySlots = card.payload.hourly.flatMap((slot) => {
            const m = /(?:T|^|\s)(\d{1,2})(?::\d{2})?\s*(am|pm)?$/iu.exec(
              slot.time.trim(),
            );
            if (!m?.[1]) return [];
            let hr = Number.parseInt(m[1], 10);
            const mer = m[2]?.toLowerCase();
            if (mer === "pm" && hr < 12) hr += 12;
            if (mer === "am" && hr === 12) hr = 0;
            if (hr < 0 || hr > 23) return [];
            return [{ hour: hr, rainPct: slot.rainPct }];
          });
        }
      }
      plainWeatherSummary = weatherOutcome.content
        .replace(/```teyrin-weather[\s\S]*?```/gu, "")
        .trim();
    }

    const prefetchedCitations: SourceCitation[] = [];
    const seenCitationIds = new Set<string>();
    const formattedEntries: {
      readonly query: string;
      readonly results: readonly {
        readonly snippet: string;
        readonly sourceId: string;
        readonly title: string;
        readonly url?: string;
      }[];
    }[] = [];
    const perResultTexts: string[] = [];
    let prefetchDegradedWikipediaOnly = false;

    for (const outcome of searchOutcomes) {
      if (!outcome || outcome.result.status !== "success") continue;
      const resultCitations = outcome.result.citations ?? [];
      const isDegradedOutcome =
        webSession.isDegradedSearchCall(outcome.callId) ||
        isDegradedWikipediaFallbackSearchV1(outcome.query, resultCitations);
      if (isDegradedOutcome) {
        prefetchDegradedWikipediaOnly = true;
      }
      const citationUrlBySourceId = new Map<string, string>();
      for (const citation of resultCitations) {
        citationUrlBySourceId.set(citation.sourceId, citation.locator);
        if (!seenCitationIds.has(citation.sourceId)) {
          seenCitationIds.add(citation.sourceId);
          prefetchedCitations.push(citation);
        }
      }
      capturedWebSearchEvidence.push({
        ...(resultCitations.length > 0
          ? {
              citations: resultCitations.map((c) => ({
                title: c.title,
                url: c.locator,
              })),
            }
          : {}),
        content: outcome.result.content.slice(0, 4_000),
        query: outcome.query,
      });
      try {
        const parsed = JSON.parse(outcome.result.content) as unknown;
        if (!Array.isArray(parsed) || parsed.length === 0) continue;
        const entryResults: {
          readonly snippet: string;
          readonly sourceId: string;
          readonly title: string;
          readonly url?: string;
        }[] = [];
        for (const rawItem of parsed.slice(0, 4)) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const record = rawItem as Record<string, unknown>;
          const sourceId =
            typeof record["sourceId"] === "string" ? record["sourceId"] : "";
          const title =
            typeof record["title"] === "string" ? record["title"] : "";
          const snippet =
            typeof record["snippet"] === "string" ? record["snippet"] : "";
          if (!sourceId || !snippet.trim()) continue;
          const url = citationUrlBySourceId.get(sourceId);
          entryResults.push({
            snippet: snippet.slice(0, 700),
            sourceId,
            title: title || url || sourceId,
            ...(url ? { url } : {}),
          });
          // Smaller Point #4: NEVER count Wikipedia-only fallback snippets as
          // decisive opening-hours or live visitor-policy fast-path evidence!
          if (
            !isDegradedOutcome ||
            (quickPrefetchPlan.factKind !== "hours" &&
              quickPrefetchPlan.factKind !== "dogs" &&
              quickPrefetchPlan.factKind !== "weather_outing")
          ) {
            // Finding 4: Treat URLs strictly as locators, NEVER as fact evidence!
            perResultTexts.push(`${title} ${snippet}`);
          }
        }
        if (entryResults.length > 0) {
          formattedEntries.push({
            query: outcome.query,
            results: entryResults,
          });
        }
      } catch {
        // Ignore malformed non-array search output (e.g. dedup/capped notes).
      }
    }

    // Start Wikimedia photo lookup immediately (non-blocking/optional) if
    // search results confirmed a public attraction domain (e.g. Cragside / Gibside).
    maybeStartPlaceGalleryLookup();

    const prefetchNowMs = nowMs();
    const officialFallbackUrl = resolveKnownOfficialVenueUrlV1(
      quickPrefetchPlan.targetSubject ?? chat.prompt,
    );
    const hasSufficientWebFacts =
      formattedEntries.length > 0 &&
      prefetchedCitations.length > 0 &&
      hasPrefetchedKeyFactsV1(quickPrefetchPlan, perResultTexts, {
        nowMs: prefetchNowMs,
      });
    const hasSufficientWeatherIfRequested =
      !weatherLookup || Boolean(plainWeatherSummary);

    if (hasSufficientWebFacts && hasSufficientWeatherIfRequested) {
      useQuickEverydayFastPath = true;
      prefetchedPublicContextMessage = {
        citations: prefetchedCitations,
        classification: "public",
        message: {
          content: [
            {
              text: formatPrefetchedPublicWebContextMessage(formattedEntries, {
                ...(prefetchDegradedWikipediaOnly
                  ? { degradedSearchFallback: true }
                  : {}),
                nowMs: prefetchNowMs,
                ...(officialFallbackUrl
                  ? { officialWebsiteUrl: officialFallbackUrl }
                  : {}),
                plan: quickPrefetchPlan,
                ...(weatherHourlySlots.length > 0
                  ? { weatherHourlySlots }
                  : {}),
                ...(plainWeatherSummary
                  ? { weatherSummary: plainWeatherSummary }
                  : {}),
              }),
              type: "text",
            },
          ],
          id: `prefetched_public_web_${createHash("sha256")
            .update(requestId, "utf8")
            .digest("hex")
            .slice(0, 20)}`,
          role: "user",
          sourceTrust: "external",
        },
      };
    } else if (
      formattedEntries.length > 0 ||
      plainWeatherSummary ||
      prefetchDegradedWikipediaOnly
    ) {
      // Finding 4 & Smaller Point #4: Prefetched snippets were inadequate or
      // search fell back to Wikipedia-only — keep tools OPEN so the model can
      // fetch an official source directly instead of guessing.
      useQuickEverydayFastPath = false;
      prefetchedPublicContextMessage = {
        ...(prefetchedCitations.length > 0
          ? { citations: prefetchedCitations }
          : {}),
        classification: "public",
        message: {
          content: [
            {
              text: formatPrefetchedPublicWebContextMessage(formattedEntries, {
                ...(prefetchDegradedWikipediaOnly
                  ? { degradedSearchFallback: true }
                  : {}),
                insufficientEvidence: true,
                nowMs: prefetchNowMs,
                ...(officialFallbackUrl
                  ? { officialWebsiteUrl: officialFallbackUrl }
                  : {}),
                plan: quickPrefetchPlan,
                ...(weatherHourlySlots.length > 0
                  ? { weatherHourlySlots }
                  : {}),
                ...(plainWeatherSummary
                  ? { weatherSummary: plainWeatherSummary }
                  : {}),
              }),
              type: "text",
            },
          ],
          id: `prefetched_partial_web_${createHash("sha256")
            .update(requestId, "utf8")
            .digest("hex")
            .slice(0, 20)}`,
          role: "user",
          sourceTrust: "external",
        },
      };
    }
  }
  const effectiveToolsAvailableForLoop = useQuickEverydayFastPath
    ? false
    : toolsAvailable;
  const {
    buildRouteIdentity,
    chatLoopPolicy,
    compactMidLoop,
    contextBudgetTokens,
    describeToolImages,
    effectiveChatMode,
    heavyWorkflow,
    initialContext,
    recentTurnMessages,
    routeHint,
    tools,
  } = await assembleChatTurnToolsAndContext(ctx, {
    activeCodeWorkspace,
    activeProjectSettings,
    activeRemoteStatus,
    attachedImages,
    capturedMemorySaved,
    chat: resolvedChat,
    clearRouteFailure,
    codingSessionActive,
    commandOutputBuffer,
    conversationFiles,
    conversationId,
    effectiveExcludeMemory,
    emitMemoryTelemetry,
    excludedFileIdSet,
    failedProviderIds,
    getTurnGoogleWorkspaceIsolated: () =>
      turnState.googleWorkspaceIsolated === true,
    heavyWorkflow: precomputedHeavyWorkflow,
    imagesVisible,
    isPrivate,
    loopRunStore,
    markConversationGoogleIsolated,
    maxResultBytes,
    onStepDetail: (toolCallId, detail) => reportStepDetail(toolCallId, detail),
    onWriteDeclined,
    options,
    priorTurnUsedStrongerModel,
    privacyMode,
    projectContinuityContext,
    projectDecisionsContext,
    projectInstructions,
    readProviderCredential,
    recentTurnMessages: precomputedRecentTurnMessages,
    requestedChatMode: requestedChat.chatMode,
    recordRouteFailure,
    repoMapPromptBlock,
    requestId,
    resolvedConversationId,
    resolveVerificationTracker: () => codingVerificationTrackerRef.current,
    reviewOnly,
    routeHint: precomputedRouteHint,
    routeReadOnlyCeiling: routeDecision.readOnlyCeiling,
    runClassification,
    runContext: {
      classification: runClassification,
      conversationId: resolvedConversationId,
      ...(runDeadlineMs !== undefined ? { deadlineMs: runDeadlineMs } : {}),
      privateMode: isPrivate,
      prompt: chat.prompt,
      runId: activeRunId,
    },
    runUsage,
    searchSources,
    slashExpansion,
    streamAdapterFor,
    taskEvents,
    taskId,
    timing,
    toolsAvailable: effectiveToolsAvailableForLoop,
    turnState,
    usageCostUsd,
    webSession,
  });
  const verifiedQuoteGuidance = computeVerifiedQuoteComparisonGuidanceV1(
    chat.prompt,
  );
  const effectiveInitialContext = [
    ...initialContext,
    ...(prefetchedPublicContextMessage ? [prefetchedPublicContextMessage] : []),
    ...(verifiedQuoteGuidance
      ? [
          {
            classification: "internal" as const,
            message: {
              content: [{ text: verifiedQuoteGuidance, type: "text" as const }],
              id: `quote_calc_${conversationId}_${taskId}`.slice(0, 64),
              role: "user" as const,
              sourceTrust: "user" as const,
            },
          },
        ]
      : []),
  ];

  timing.mark("request_prepared");
  // Pre-query hybrid semantic + BM25 recall off-blocking-path (bounded so
  // an offline Ollama instance adds zero latency and falls back to BM25).
  // F01 boundary: never pull higher-sensitivity turns (e.g. confidential or
  // restricted) from OTHER conversations into a lower-sensitivity chat.
  const maxCrossConversationClassification: DataClassification =
    runClassification === "restricted" ? "confidential" : runClassification;
  const prequeriedSemanticRecall = effectiveExcludeMemory
    ? undefined
    : await rtPrequerySemanticRecall(
        ctx,
        chat.prompt,
        conversationId,
        maxCrossConversationClassification,
      );
  timing.mark("recall_done");
  const toolLabelsByName = new Map(
    tools.map((tool) => [tool.name, tool.label]),
  );
  const capturedToolSteps: FounderStateModule.PersistedToolStepV1[] = [];
  const capturedCitations: FounderStateModule.PersistedCitationV1[] = [];
  const stepIndexByCallId = new Map<string, number>();
  const pendingRunningSteps: FounderStateModule.PersistedToolStepV1[] = [];
  const pendingCompletedSteps: FounderStateModule.PersistedToolStepV1[] = [];
  const emittedRunningSteps: {
    readonly id: string;
    readonly label: string;
    readonly round: number;
    readonly toolName?: string;
  }[] = [];
  let syntheticStepSeq = 0;
  let capturedThinking = "";
  let capturedRoute: FounderStateModule.PersistedRunRouteV1 | undefined;
  let finalVerificationStatus: ChatLoopVerificationStatusV1 | undefined;
  let finalVerificationReason: string | undefined;
  const capturedAuthor: FounderStateModule.PersistedRunAuthorV1 =
    chat.author ?? "owner";
  const codingVerificationTracker = codingSessionActive
    ? new CodingVerificationTracker({
        now: () => new Date(ctx.state.now()),
        prompt: chat.prompt,
        ...(activeCodeWorkspaceRoot
          ? { workspaceRoot: activeCodeWorkspaceRoot }
          : {}),
      })
    : undefined;
  const codingTelemetry = codingSessionActive
    ? new CodingPerformanceTelemetryTrackerV1(ctx.state.now())
    : undefined;
  codingVerificationTrackerRef.current = codingVerificationTracker;
  const requiresPlanInspection =
    effectiveChatMode === "plan" &&
    codingSessionActive &&
    /^\s*(?:please\s+)?(?:read|inspect|review)\b/iu.test(chat.prompt);
  const escalationMonitor = new MidTaskEscalationMonitorV1();
  const escalationAbortController = new AbortController();
  const onParentSignalAbort = () => escalationAbortController.abort();
  options?.signal?.addEventListener("abort", onParentSignalAbort, {
    once: true,
  });
  const loopSignal = escalationAbortController.signal;
  let escalationTriggered:
    | {
        readonly evaluation: MidTaskEscalationEvaluationV1;
        readonly escalatedClassification: DataClassification;
        readonly handover: TaskHandoverRecordV2;
      }
    | undefined;

  const hooks = new ctx.state.AgentHookRegistryV1({
    postToolUse: [
      async (context) => {
        if (isGoogleWorkspaceToolName(context.toolName)) {
          markConversationGoogleIsolated();
        }
        if (
          context.toolName !== "memory_search" &&
          context.toolName !== "memory_save" &&
          context.toolName !== "memory_forget" &&
          context.toolName !== "decision_record"
        ) {
          turnState.hasSeenUntrustedToolOutput = true;
        }
        const existingIndex = stepIndexByCallId.get(context.toolCallId);
        const existing =
          existingIndex !== undefined
            ? capturedToolSteps[existingIndex]
            : undefined;
        const status: FounderStateModule.PersistedToolStepStatusV1 =
          declinedToolCallIds.has(context.toolCallId)
            ? "denied"
            : context.status === "error"
              ? "failed"
              : "completed";
        const argsPreview =
          existing?.argsPreview ??
          (context.argumentsValue
            ? formatRedactedPreview(context.argumentsValue, 500)
            : undefined);
        const outputPreview = formatRedactedPreview(
          context.result.content,
          800,
        );
        timing.recordTool?.(
          context.toolName,
          context.durationMs,
          context.status === "error" ? "error" : "ok",
        );
        if (
          context.status === "success" &&
          (context.toolName === "weather.forecast" ||
            context.toolName === "web.search")
        ) {
          for (const card of extractValidatedRichCardsFromToolOutput(
            context.result.content,
          )) {
            captureRichCard(card);
          }
          if (
            context.toolName === "web.search" &&
            typeof context.argumentsValue?.["query"] === "string"
          ) {
            const toolCitations = context.result.citations ?? [];
            capturedWebSearchEvidence.push({
              ...(toolCitations.length > 0
                ? {
                    citations: toolCitations.map((c) => ({
                      title: c.title,
                      url: c.locator,
                    })),
                  }
                : {}),
              content: context.result.content.slice(0, 4_000),
              query: context.argumentsValue["query"],
            });
          }
          maybeStartPlaceGalleryLookup();
        }
        const completedStep: FounderStateModule.PersistedToolStepV1 = {
          ...(argsPreview ? { argsPreview } : {}),
          durationMs: Math.max(0, Math.round(context.durationMs)),
          id: context.toolCallId,
          label:
            existing?.label ??
            toolLabelsByName.get(context.toolName) ??
            context.toolName,
          name: context.toolName,
          ...(outputPreview ? { outputPreview } : {}),
          phase: "completed",
          round: context.round,
          status,
        };
        if (existingIndex !== undefined) {
          capturedToolSteps[existingIndex] = completedStep;
        } else {
          stepIndexByCallId.set(context.toolCallId, capturedToolSteps.length);
          capturedToolSteps.push(completedStep);
        }
        const staleRunningIdx = pendingRunningSteps.findIndex(
          (step) => step.id === context.toolCallId,
        );
        if (staleRunningIdx >= 0) {
          pendingRunningSteps.splice(staleRunningIdx, 1);
        }
        pendingCompletedSteps.push(completedStep);
        if (
          codingVerificationTracker &&
          !declinedToolCallIds.has(context.toolCallId)
        ) {
          codingVerificationTracker.recordPostToolUse(context);
        }
        if (codingTelemetry) {
          const isRead =
            context.toolName === "code.read" ||
            context.toolName === "code.lookup";
          const isVerification =
            context.toolName === "code.verify" ||
            context.toolName === "code.test";
          const readArgs = context.argumentsValue as
            Record<string, unknown> | undefined;
          const readKey =
            isRead && typeof readArgs?.["path"] === "string"
              ? `${context.toolName}:${readArgs["path"]}:${String(readArgs["startLine"] ?? "")}:${String(readArgs["endLine"] ?? "")}`
              : undefined;
          codingTelemetry.recordToolCall({
            durationMs: context.durationMs ?? 0,
            isBrowser: context.toolName.startsWith("browser."),
            isRead,
            isVerification,
            ...(readKey ? { readKey } : {}),
            toolName: context.toolName,
          });
          if (
            context.status === "success" &&
            (context.toolName === "code.replace" ||
              context.toolName === "code.edit" ||
              context.toolName === "code.move" ||
              context.toolName === "code.delete")
          ) {
            codingTelemetry.recordFileMutation();
          }
          if (context.status === "error") {
            codingTelemetry.recordFailedRetry(false);
          }
        }
        escalationMonitor.recordToolTurn({
          toolName: context.toolName,
          argumentsValue: context.argumentsValue,
          status: declinedToolCallIds.has(context.toolCallId)
            ? "denied"
            : context.status === "error"
              ? "failed"
              : "completed",
          round: context.round,
          contextBudgetTokens,
        });
        // Keep single-agent runs continuous without interrupting them mid-turn
        // to restart inside a separate multi-agent orchestrator.
        if (
          explicitOrchestratePrompt &&
          !turnState.googleWorkspaceIsolated &&
          !googleWorkspaceRoutingRequired &&
          escalationMonitor.detectTrigger() &&
          !escalationTriggered &&
          !options?.signal?.aborted
        ) {
          const activeProvider = turnState.resolvedProvider;
          const currentlyFreeOrLocal = activeProvider
            ? activeProvider.policy.endpointProfile.dataHandling.local ===
                true || isSubscriptionBackedCliProvider(activeProvider.id)
            : true;
          const snap = escalationMonitor.snapshot();
          const touchedFiles = [
            ...new Set([
              ...snap.distinctFilesRead,
              ...snap.distinctFilesEdited,
            ]),
          ];
          const escalatedClassification = classifyEscalationTouchedFiles({
            baseClassification: turnState.observedClassification,
            touchedFiles,
          });
          const targetProfile = await rtEstimateEscalationTargetProfile(ctx, {
            classification: escalatedClassification,
            goal: chat.prompt,
            isCodingGitTarget:
              routeDecision.domain === "coding" &&
              Boolean(activeCodeWorkspace) &&
              isGitRepo,
            scheduledReadOnly: options?.scheduledReadOnly,
          });
          const evaluation = await escalationMonitor.evaluateEscalation({
            workforcePolicy,
            privacyMode,
            userOverride: chat.chatMode,
            readOnlyCeiling: routeDecision.readOnlyCeiling,
            domain: routeDecision.domain,
            hasProjectFolder: Boolean(activeCodeWorkspace),
            isGitRepo,
            isHostExecution: activeCodeWorkspace
              ? workspaceRunsOnHost(activeCodeWorkspace)
              : false,
            turnKnownPaidSpendUsd,
            estimatedEscalationCostUsd:
              targetProfile.estimatedEscalationCostUsd,
            currentlyFreeOrLocal,
            targetIsFreeLocal: targetProfile.targetIsFreeLocal,
            targetIsPaidApi: targetProfile.targetIsPaidApi,
            runId: options?.execution?.runId ?? requestId,
            taskId,
            approveWrite: options?.approveWrite,
            signal: options?.signal,
          });
          if (
            evaluation.shouldEscalate &&
            evaluation.targetPipeline &&
            evaluation.triggerReason &&
            !options?.signal?.aborted
          ) {
            const handover = await compileEscalationHandoverV2({
              originalPrompt: chat.prompt,
              readOnlyCeiling:
                evaluation.targetPipeline === "non_git_read_only_orchestrate"
                  ? true
                  : routeDecision.readOnlyCeiling,
              dataClassification: escalatedClassification,
              privacyMode,
              ...(activeCodeWorkspaceRoot
                ? { workspaceRoot: activeCodeWorkspaceRoot }
                : {}),
              budgetCapUsd: (() => {
                const caps = [
                  workforcePolicy.taskBudgetEnabled === true
                    ? workforcePolicy.maxTaskBudgetUsd
                    : undefined,
                  chat.budgetUsd,
                ].filter(
                  (value): value is number =>
                    value !== undefined && Number.isFinite(value) && value > 0,
                );
                return caps.length > 0 ? Math.min(...caps) : 0;
              })(),
              remainingBudgetUsd: evaluation.remainingBudgetUsd,
              elapsedMs: Math.max(0, ctx.state.now() - turnStartedAt),
              snapshot: snap,
              triggerReason: evaluation.triggerReason,
              sourceRunId: options?.execution?.runId ?? requestId,
              ...(options?.execution?.attemptId
                ? { parentExecutionId: options.execution.attemptId }
                : {}),
              nextStep:
                evaluation.targetPipeline === "git_coding_orchestrate"
                  ? "Plan and execute parallel worktree changes from verified discoveries."
                  : "Plan and execute parallel read-only specialist investigation from verified discoveries.",
            });
            escalationTriggered = {
              evaluation,
              escalatedClassification,
              handover,
            };
            escalationAbortController.abort();
          }
        }
      },
    ],
    preToolUse: [
      (context) => {
        if (isGoogleWorkspaceToolName(context.toolName)) {
          markConversationGoogleIsolated();
        }
        if (context.toolName === "web.search" && webSession) {
          recordWebSearchToolRoundV1(
            webSession,
            context.toolCallId,
            context.round,
          );
        }
        const argsPreview = formatRedactedPreview(
          context.argumentsValue,
          context.toolName === PLAN_TOOL_NAME ? PLAN_PREVIEW_CHARS : 500,
        );
        const runningStep: FounderStateModule.PersistedToolStepV1 = {
          ...(argsPreview ? { argsPreview } : {}),
          id: context.toolCallId,
          label: toolLabelsByName.get(context.toolName) ?? context.toolName,
          name: context.toolName,
          phase: "running",
          round: context.round,
          status: "running",
        };
        const existingIndex = stepIndexByCallId.get(context.toolCallId);
        if (existingIndex !== undefined) {
          capturedToolSteps[existingIndex] = runningStep;
        } else {
          stepIndexByCallId.set(context.toolCallId, capturedToolSteps.length);
          capturedToolSteps.push(runningStep);
        }
        pendingRunningSteps.push(runningStep);
      },
    ],
    ...(codingVerificationTracker
      ? {
          stop: [
            createCodingStopHook({
              chatMode: effectiveChatMode,
              prompt: chat.prompt,
              tracker: codingVerificationTracker,
            }),
            ctx.state.createCodingCompletionStopHookV1({
              getRunEvents: (runId) =>
                chatLoopPolicy.runStore.events(ctx.state.session.scope, runId),
              prompt: chat.prompt,
              readOnly:
                effectiveChatMode === "ask" || effectiveChatMode === "plan",
            }),
            ...(requiresPlanInspection
              ? [
                  ({
                    stopHookContinuations,
                  }: {
                    readonly stopHookContinuations?: number;
                  }) => {
                    const inspected = capturedToolSteps.some(
                      (step) =>
                        step.name === "code.read" &&
                        step.status === "completed",
                    );
                    if (inspected) return { action: "allow" as const };
                    return {
                      action:
                        (stopHookContinuations ?? 0) > 0
                          ? ("incomplete" as const)
                          : ("continue" as const),
                      reason:
                        "The requested source inspection has not completed. Use code.read on the requested files before proposing code changes.",
                      verificationStatus: "needs_verification" as const,
                    };
                  },
                ]
              : []),
          ],
        }
      : {}),
  });
  const allowLocalOnlyMemories =
    routeHint.isLocalModel === true ||
    chat.routeId === "ollama" ||
    runClassification === "restricted" ||
    (privacyMode === "incognito" && chat.incognitoLocalOnly === true);
  const localOnlyMemoryTexts = effectiveExcludeMemory
    ? new Set<string>()
    : rtLoadLocalOnlyMemoryTexts(ctx);
  const baseFounderState = ephemeralPersistence
    ? ephemeralPersistence.founderState
    : ctx.state.founderState;
  const conversationProxyToRaw = new WeakMap<object, object>();
  const wrapConversationForHistorySanitization = <T extends object>(
    rawConversation: T,
  ): T => {
    const sanitizeEntries = <
      E extends {
        readonly message: { readonly content: string; readonly role: string };
      },
    >(
      entries: readonly E[],
    ): readonly E[] =>
      entries.map((entry) => {
        if (entry.message.role !== "assistant") return entry;
        const cleaned = stripInlineDataImagesFromText(entry.message.content);
        if (cleaned === entry.message.content) return entry;
        return {
          ...entry,
          message: {
            ...entry.message,
            content: cleaned,
          },
        };
      });
    const proxy = new Proxy(rawConversation, {
      get(target, prop, receiver) {
        if (prop === "project") {
          return (...args: unknown[]) => {
            const fn = Reflect.get(target, prop, target) as (
              ...a: unknown[]
            ) => readonly {
              readonly message: {
                readonly content: string;
                readonly role: string;
              };
            }[];
            return sanitizeEntries(fn.apply(target, args));
          };
        }
        if (prop === "recentWindow") {
          return (...args: unknown[]) => {
            const fn = Reflect.get(target, prop, target) as (
              ...a: unknown[]
            ) => readonly {
              readonly message: {
                readonly content: string;
                readonly role: string;
              };
            }[];
            return sanitizeEntries(fn.apply(target, args));
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    conversationProxyToRaw.set(proxy, rawConversation);
    return proxy;
  };
  const escalationSafeFounderState = new Proxy(baseFounderState, {
    get(target, prop, receiver) {
      if (prop === "loadConversation") {
        return (
          ...args: Parameters<typeof baseFounderState.loadConversation>
        ) =>
          wrapConversationForHistorySanitization(
            target.loadConversation(...args),
          );
      }
      if (prop === "saveConversation") {
        return (
          ...args: Parameters<typeof baseFounderState.saveConversation>
        ) => {
          const [conversation, ...rest] = args;
          const unwrapped =
            (conversationProxyToRaw.get(conversation as unknown as object) as
              typeof conversation | undefined) ?? conversation;
          return target.saveConversation(unwrapped, ...rest);
        };
      }
      if (prop === "appendChatRunInTransaction") {
        return (
          ...args: Parameters<
            typeof baseFounderState.appendChatRunInTransaction
          >
        ) => {
          if (escalationTriggered && !options?.signal?.aborted) {
            return args[1];
          }
          const [conversation, ...rest] = args;
          const unwrapped =
            (conversationProxyToRaw.get(conversation as unknown as object) as
              typeof conversation | undefined) ?? conversation;
          return target.appendChatRunInTransaction(unwrapped, ...rest);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let aiCalls = 0;
  let lastModelTier: "fast" | "strong" = "strong";
  const runtime = new ctx.state.DesktopChatRuntime({
    classifySteeringNote: (note) => classifyUserPrompt(note).classification,
    compactMidLoop,
    contextBudgetTokens,
    describeToolImages,
    ...(effectiveExcludeMemory
      ? { excludeMemory: true }
      : {
          embedMemoryText: async (text) =>
            (await ctx.state.localEmbedder.embedOne(text)).vector,
          loadMemoryWithEmbeddings: () =>
            rtLoadRelevanceGatedMemoryForTurn(ctx, {
              activeCodeWorkspace: Boolean(activeCodeWorkspace),
              allowLocalOnly: allowLocalOnlyMemories,
              codingSessionActive,
              hasAttachedImages: attachedImages.length > 0,
              prompt: chat.prompt,
              recentMessages: recentTurnMessages,
            }),
          onMemoryUsed: (used) => {
            capturedMemoryUsed.length = 0;
            // Shown once the reply is finished, and only for facts it used.
            capturedMemoryUsed.push(...used);
          },
        }),
    hooks,
    ...(!isPrivate && ctx.state.projectId
      ? { projectId: ctx.state.projectId }
      : {}),
    resolveProjectName: (pid) => ctx.state.resolveProjectName?.(pid) ?? pid,
    ...(effectiveExcludeMemory
      ? {}
      : {
          recall: (query, recallOptions) => {
            const enrichHit = <
              T extends {
                readonly content: string;
                readonly conversationId: string;
                readonly role?: string;
              },
            >(
              hit: T,
            ): T => {
              let next = hit;
              if (next.role === "assistant") {
                const cleaned = stripInlineDataImagesFromText(next.content);
                if (cleaned !== next.content) {
                  next = { ...next, content: cleaned };
                }
              }
              if (next.conversationId !== conversationId) {
                try {
                  const summary = ctx.state.founderState
                    .listSidebarConversations()
                    .find((c) => c.conversationId === next.conversationId);
                  const projectName = summary?.projectId
                    ? ctx.state.resolveProjectName?.(summary.projectId)
                    : undefined;
                  if (summary?.title || projectName) {
                    next = {
                      ...next,
                      ...(summary?.title
                        ? { conversationTitle: summary.title }
                        : {}),
                      ...(projectName ? { projectName } : {}),
                    };
                  }
                } catch {
                  // Metadata enrichment is best-effort.
                }
              }
              return next;
            };
            const sanitizeHits = <
              T extends {
                readonly content: string;
                readonly conversationId: string;
                readonly role?: string;
              },
            >(
              hits: readonly T[],
            ): readonly T[] => hits.map(enrichHit);
            const filterRecallForTurn = <
              T extends {
                readonly content: string;
                readonly conversationId: string;
                readonly role?: string;
              },
            >(
              hits: readonly T[],
            ): readonly T[] => {
              const filtered = filterCrossConversationRecallForTurnV1(hits, {
                activeCodeWorkspace: Boolean(activeCodeWorkspace),
                codingSessionActive,
                conversationId,
                hasAttachedImages: attachedImages.length > 0,
                prompt: query,
                recentMessages: recentTurnMessages,
              });
              if (!ctx.state.projectId || filtered.length <= 1) return filtered;
              try {
                const projectMap = new Map<string, string | undefined>();
                for (const entry of ctx.state.founderState.listSidebarConversations()) {
                  projectMap.set(entry.conversationId, entry.projectId);
                }
                return prioritiseProjectRecallHitsV1(filtered, {
                  activeProjectId: ctx.state.projectId,
                  conversationProjectById: projectMap,
                  currentConversationId: conversationId,
                });
              } catch {
                return filtered;
              }
            };
            if (prequeriedSemanticRecall && query === chat.prompt) {
              const filtered = filterRecallForTurn(
                prequeriedSemanticRecall.filter(
                  (hit) => !recallOptions.excludeEventIds.has(hit.eventId),
                ),
              ).slice(0, 4);
              if (filtered.length > 0) return sanitizeHits(filtered);
            }
            return sanitizeHits(
              filterRecallForTurn(
                ctx.state.conversationMemory.recall(query, {
                  ...recallOptions,
                  maxCrossConversationClassification,
                }),
              ),
            );
          },
        }),
    estimateCostUsdCents: (_route, usage) => {
      const provider = turnState.resolvedProvider;
      if (!provider) return 0;
      const modelId = provider.policy.endpointProfile.permittedModels[0] ?? "";
      const accounting = resolveExternalEngineAccounting(provider.id, modelId, {
        isLocal: provider.policy.endpointProfile.dataHandling.local,
        ...(currentPrice ? { knownPrice: currentPrice } : {}),
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
      });
      if (accounting.knownFree || isKnownFreeCliModel(provider.id, modelId)) {
        return 0;
      }
      if (currentPrice) {
        return Math.ceil(usageCostUsd(usage, currentPrice) * 100);
      }
      if (accounting.actualSpendUsd !== undefined) {
        return Math.ceil(accounting.actualSpendUsd * 100);
      }
      if (
        provider.id === "opencode-cli" &&
        (options?.scheduledReadOnly === true ||
          options?.maxCostUsdCentsPerRun !== undefined)
      ) {
        throw new TypeError(
          "OpenCode has no approved scheduled price ceiling. Authorise unknown-price execution or use a priced route.",
        );
      }
      if (provider.scheduledPricingCeilingUsdCentsPerMillionTokens !== null) {
        return estimateRuntimeScheduledCostUsdCents(
          provider,
          usage.totalTokens,
        );
      }
      // Interactive turn on an unpriced route (such as explicitly chosen
      // opencode-cli): leave runUsage.costUsd undefined so unknown spend is
      // never recorded or reported as $0.
      runUsage.costUsd = undefined;
      return 0;
    },
    chatLoopPolicy: {
      ...chatLoopPolicy,
      citationRepairMode: "strip_and_attach" as const,
      ...(activeCodeWorkspaceRoot
        ? { workspaceRoot: activeCodeWorkspaceRoot }
        : {}),
    },
    founderState: escalationSafeFounderState,
    initialContext: effectiveInitialContext,
    onRunUsage: (usage) => {
      if (usage.cacheCreationTokens !== undefined) {
        runUsage.cacheCreationTokens = usage.cacheCreationTokens;
      }
      if (usage.cacheReadTokens !== undefined) {
        runUsage.cacheReadTokens = usage.cacheReadTokens;
      }
      options?.onRunUsage?.(usage);
    },
    ...(ephemeralPersistence
      ? ephemeralPersistence.parentExecution
        ? { parentExecution: ephemeralPersistence.parentExecution }
        : {}
      : options?.execution
        ? {
            parentExecution: {
              attemptId: options.execution.attemptId,
              requestId: options.execution.requestId,
              runId: options.execution.runId,
              userEventId: options.execution.userEventId,
            },
          }
        : {}),
    providerFabric: {
      stream: async function* (
        request: ModelRequest,
        streamOptions?: {
          readonly maxCompletionTokens?: number;
          readonly maxPromptTokens?: number;
          readonly maxWallClockMs?: number;
          readonly signal?: AbortSignal;
        },
      ) {
        if (!turnState.resolvedProvider) {
          throw new TypeError(
            "Provider routing did not complete before dispatch.",
          );
        }
        const googleIsolatedAtEgress =
          turnState.googleWorkspaceIsolated === true ||
          googleWorkspaceRoutingRequired;
        let effectiveStreamProvider = turnState.resolvedProvider;
        let egressRequest = request;
        if (googleIsolatedAtEgress) {
          if (
            !isGoogleWorkspaceCompliantRoute({
              endpoint: effectiveStreamProvider.policy.endpointProfile.endpoint,
              isLocal:
                effectiveStreamProvider.policy.endpointProfile.dataHandling
                  .local,
              modelId: egressRequest.model,
              providerId: effectiveStreamProvider.id,
            })
          ) {
            console.info("[google-workspace-isolation] blocked_at_egress", {
              conversationHash: googleConversationAuditHash(
                resolvedConversationId,
              ),
              model: egressRequest.model,
              providerId: effectiveStreamProvider.id,
              reason: "non_compliant_provider",
            });
            throw new TypeError(
              formatGoogleWorkspaceBlockedMessage(
                effectiveStreamProvider.displayName,
                effectiveStreamProvider.id,
                egressRequest.model,
              ),
            );
          }
          if (effectiveStreamProvider.id === "openrouter") {
            effectiveStreamProvider = withOpenRouterGoogleWorkspaceZdrPolicy(
              effectiveStreamProvider,
            );
            egressRequest = {
              ...egressRequest,
              requirements: {
                ...egressRequest.requirements,
                zeroRetention: true,
              },
            };
          }
        }
        turnState.seenMessages = egressRequest.messages;
        const basePolicy =
          options?.maxCostUsdCentsPerRun === undefined
            ? effectiveStreamProvider.policy
            : runtimeScheduledProviderPolicy(
                effectiveStreamProvider,
                options.maxCostUsdCentsPerRun,
              );
        const isLocalRoute =
          effectiveStreamProvider.policy.endpointProfile.dataHandling.local ===
          true;
        // Honour verified >=512k prefix-cached cloud budgets (computed by rtContextBudget)
        // end-to-end without relaxing scheduled, local, unknown, or <512k limits.
        const maxPromptCap =
          options?.maxCostUsdCentsPerRun === undefined &&
          !isLocalRoute &&
          contextBudgetTokens !== undefined &&
          contextBudgetTokens > basePolicy.limits.maxPromptTokens
            ? Math.min(384_000, contextBudgetTokens)
            : basePolicy.limits.maxPromptTokens;
        const policy =
          maxPromptCap === basePolicy.limits.maxPromptTokens
            ? basePolicy
            : {
                ...basePolicy,
                limits: {
                  ...basePolicy.limits,
                  maxPromptTokens: maxPromptCap,
                },
              };
        const attemptStartedAt = nowMs();
        const attemptTaskKind =
          taskKind ??
          classifyTurnTaskKind({
            codingSessionActive,
            hasActiveCodeWorkspace: Boolean(activeCodeWorkspace),
            prompt: chat.prompt,
            recentMessages: recentTurnMessages,
            requirements: { vision: attachedImages.length > 0 },
          });
        lastProviderFailureError = undefined;
        let effectiveStreamOptions:
          ModelFabricModule.ProviderInvocationOptionsV1 | undefined =
          streamOptions;
        const approvedPromptTokens = Math.min(
          policy.limits.maxPromptTokens,
          streamOptions?.maxPromptTokens ?? policy.limits.maxPromptTokens,
        );
        const everydayPersonalChat =
          !codingSessionActive &&
          !activeCodeWorkspace &&
          !heavyWorkflow &&
          !reviewOnly &&
          !googleIsolatedAtEgress &&
          isEverydayPersonalOutingOrLifePrompt(
            chat.prompt,
            recentTurnMessages,
            { hasAttachedImages: attachedImages.length > 0 },
          );
        const isOllamaProvider =
          effectiveStreamProvider.id === "ollama" ||
          (isLocalRoute &&
            (effectiveStreamProvider.displayName
              .toLowerCase()
              .includes("ollama") ||
              effectiveStreamProvider.policy.endpointProfile.endpoint.includes(
                ":11434",
              )));
        const isDeepOrCodingTurn =
          codingSessionActive ||
          Boolean(activeCodeWorkspace) ||
          heavyWorkflow ||
          reviewOnly ||
          effectiveChatMode === "build" ||
          effectiveChatMode === "plan" ||
          chat.intent === "research" ||
          routeDecision.domain === "research" ||
          chat.pace === "thorough" ||
          isCodingRelatedPrompt(chat.prompt) ||
          turnIntent.hasCodingIntent ||
          attemptTaskKind === "coding" ||
          attemptTaskKind === "reasoning";
        const isQuickEverydayTurn =
          !isDeepOrCodingTurn &&
          (useQuickEverydayFastPath ||
            everydayPersonalChat ||
            quickPrefetchAutoQuickEligible ||
            isLeanLocalAsk ||
            chat.pace === "quick");
        const regional = ctx.state.founderState.loadRegionalPreferences?.();
        const preferredUnitsHint = regional && regionalStyleHintV1(regional);
        let preparedRequest = applyQuickEverydayOllamaReasoningEffortV1(
          sanitizeProviderToolResultMessages(
            applyHouseAnswerStyleAndLocalMemoryGuard(egressRequest, {
              everydayPersonalChat,
              isLocalProvider: isLocalRoute,
              localOnlyTexts: localOnlyMemoryTexts,
              nowMs: ctx.state.now(),
              ...(preferredUnitsHint ? { preferredUnitsHint } : {}),
              productPicks: wantsProductPicksV1(chat.prompt),
              visualAnswers:
                !codingSessionActive && !activeCodeWorkspace && !reviewOnly,
            }),
          ),
          {
            ...(chat.pace ? { explicitPace: chat.pace } : {}),
            isDeepOrCodingTurn,
            isOllamaProvider,
            isQuickEverydayTurn,
          },
        );
        preparedRequest = applyQuickEverydayFreePlanReasoningEffortV1(
          preparedRequest,
          {
            isQuickEverydayTurn,
            providerId: effectiveStreamProvider.id,
          },
        );
        // Finding 3 (caller side): Disable the 20s Ollama thinking-stall abort
        // on coding, research, thorough, high-effort, and non-quick turns so
        // local reasoning models like Qwen 3/3.5 can complete deep thinking.
        // (`isDeepOrCodingTurn` already includes `chat.pace === "thorough"`.)
        if (
          isOllamaProvider &&
          (isDeepOrCodingTurn ||
            preparedRequest.reasoningEffort === "high" ||
            !isQuickEverydayTurn)
        ) {
          const nextStreamOptions: ModelFabricModule.ProviderInvocationOptionsV1 =
            {
              ...(effectiveStreamOptions ?? {}),
              thinkingStallTimeoutMs: 0,
            };
          effectiveStreamOptions = nextStreamOptions;
        }
        // Defense-in-depth: immediately remove web.search / web.fetch from
        // the outbound model tool list once the per-turn limit is reached so
        // the model cannot burn extra AI calls retrying capped searches.
        if (
          webSession &&
          preparedRequest.tools &&
          preparedRequest.tools.length > 0
        ) {
          const dropSearch = !webSession.hasRemainingSearches();
          const dropFetch = !webSession.hasRemainingFetches();
          if (dropSearch || dropFetch) {
            const remainingTools = preparedRequest.tools.filter(
              (tool) =>
                (!dropSearch || tool.name !== "web.search") &&
                (!dropFetch || tool.name !== "web.fetch"),
            );
            if (remainingTools.length !== preparedRequest.tools.length) {
              const { tools: _droppedTools, ...restWithoutTools } =
                preparedRequest;
              void _droppedTools;
              preparedRequest =
                remainingTools.length > 0
                  ? { ...preparedRequest, tools: remainingTools }
                  : {
                      ...restWithoutTools,
                      requirements: {
                        ...preparedRequest.requirements,
                        jsonSchema: false,
                        toolCalling: false,
                      },
                    };
            }
          }
        }
        if (
          googleIsolatedAtEgress &&
          effectiveStreamProvider.id === "openrouter"
        ) {
          preparedRequest = {
            ...preparedRequest,
            requirements: {
              ...preparedRequest.requirements,
              zeroRetention: true,
            },
          };
        }
        if (estimateRequestTokens(preparedRequest) > approvedPromptTokens) {
          let targetTokens = Math.max(
            512,
            Math.floor(approvedPromptTokens * 0.92),
          );
          for (let pass = 0; pass < 4; pass += 1) {
            preparedRequest = sanitizeProviderToolResultMessages(
              fitModelRequestToPromptTokenLimit(preparedRequest, targetTokens),
            );
            if (
              estimateRequestTokens(preparedRequest) <= approvedPromptTokens
            ) {
              break;
            }
            targetTokens = Math.max(512, Math.floor(targetTokens * 0.78));
          }
        }
        // A reply that is stopped or cut off never receives the provider's
        // final usage event; this round's cost is then estimated from the
        // prompt and the output already streamed, so spend caps still see it.
        let roundDispatched = false;
        let roundCompleted = false;
        let roundStreamedChars = 0;
        const roundProvider = turnState.resolvedProvider;
        const accountInterruptedRound = (): void => {
          if (!roundDispatched || roundCompleted) return;
          if (!streamOptions?.signal?.aborted && roundStreamedChars === 0) {
            return;
          }
          const estimatedUsage = {
            completionTokens: Math.ceil(roundStreamedChars / 4),
            promptTokens: estimateRequestTokens(preparedRequest),
          };
          runUsage.promptTokens += estimatedUsage.promptTokens;
          runUsage.completionTokens += estimatedUsage.completionTokens;
          runUsage.model ||= request.model;
          runUsage.provider ||= roundProvider.displayName;
          const interruptedAccounting = resolveExternalEngineAccounting(
            roundProvider.id,
            request.model,
            {
              isLocal:
                roundProvider.policy.endpointProfile.dataHandling.local ===
                true,
            },
          );
          const interruptedRoundId = `${activeRunId}_r${++usageRoundSeq}`;
          let interruptedCostClass:
            "local_free" | "subscription" | "token_estimated" | "unpriced" =
            "unpriced";
          let interruptedEstUsd = 0;
          if (
            interruptedAccounting.knownFree ||
            isKnownFreeCliModel(roundProvider.id, request.model)
          ) {
            tokenEstimatedRounds += 1;
            interruptedCostClass =
              roundProvider.policy.endpointProfile.dataHandling.local === true
                ? "local_free"
                : "subscription";
          } else if (currentPrice) {
            interruptedEstUsd = usageCostUsd(estimatedUsage, currentPrice);
            tokenEstimatedRounds += 1;
            turnKnownPaidSpendUsd += interruptedEstUsd;
            interruptedCostClass = "token_estimated";
            runUsage.costUsd = turnKnownPaidSpendUsd;
          } else {
            unknownCostRounds += 1;
            runUsage.costUsd =
              turnKnownPaidSpendUsd > 0 ? turnKnownPaidSpendUsd : undefined;
          }
          if (!isPrivate) {
            try {
              ctx.state.usageLog.recordRound({
                attemptStatus: "interrupted",
                costClass: interruptedCostClass,
                estimatedCostUsd: interruptedEstUsd,
                inputTokens: estimatedUsage.promptTokens,
                model: request.model,
                outputTokens: estimatedUsage.completionTokens,
                provider: roundProvider.displayName,
                roundId: interruptedRoundId,
                runId: activeRunId,
              });
            } catch {
              // Usage persistence failures must never abort chat recovery.
            }
          }
        };
        try {
          const isLocalCall =
            turnState.resolvedProvider.policy.endpointProfile.dataHandling
              .local === true;
          if (chat.budgetUsd !== undefined && !isLocalCall) {
            if (currentPrice === undefined && turnKnownPaidSpendUsd > 0) {
              throw new RollingSpendCapExceededError({
                capUsd: chat.budgetUsd,
                inFlightReservedUsd: 0,
                ok: false,
                period: "daily",
                reason: `Run budget cap ($${chat.budgetUsd.toFixed(2)}) is active; refusing an unpriced cloud call after $${turnKnownPaidSpendUsd.toFixed(4)} was already spent.`,
                requestedUsd: turnKnownPaidSpendUsd,
                spentUsd: turnKnownPaidSpendUsd,
              });
            }
            const completionReserveTokens = Math.min(
              1_024,
              streamOptions?.maxCompletionTokens ??
                policy.limits.maxCompletionTokens,
            );
            const estimatedNextCallUsd = currentPrice
              ? usageCostUsd(
                  {
                    completionTokens: completionReserveTokens,
                    promptTokens: estimateRequestTokens(preparedRequest),
                  },
                  currentPrice,
                )
              : 0;
            const requestedUsd = turnKnownPaidSpendUsd + estimatedNextCallUsd;
            if (
              turnKnownPaidSpendUsd >= chat.budgetUsd ||
              requestedUsd > chat.budgetUsd
            ) {
              throw new RollingSpendCapExceededError({
                capUsd: chat.budgetUsd,
                inFlightReservedUsd: 0,
                ok: false,
                period: "daily",
                reason: `Run budget cap ($${chat.budgetUsd.toFixed(2)}) reached before dispatching the next model call.`,
                requestedUsd,
                spentUsd: turnKnownPaidSpendUsd,
              });
            }
          }
          const rollingReservation = rtReserveRollingSpendForProviderCall(ctx, {
            basePriorSpendUsd: turnKnownPaidSpendUsd,
            estimatedPromptTokens: estimateRequestTokens(preparedRequest),
            isLocal:
              turnState.resolvedProvider.policy.endpointProfile.dataHandling
                .local === true,
            modelId: request.model,
            price: currentPrice,
            providerId: turnState.resolvedProvider.id,
            requestedMaxCompletionTokens:
              streamOptions?.maxCompletionTokens ??
              policy.limits.maxCompletionTokens,
            reservationId: requestId,
          });
          if (
            effectiveStreamOptions?.maxCompletionTokens === undefined ||
            rollingReservation.maxCompletionTokens <
              effectiveStreamOptions.maxCompletionTokens
          ) {
            effectiveStreamOptions = {
              ...effectiveStreamOptions,
              maxCompletionTokens: rollingReservation.maxCompletionTokens,
            };
          }
          const apiKey = turnState.resolvedProvider.requiresCredential
            ? await readProviderCredential(
                turnState.resolvedProvider.id as Exclude<
                  FounderProviderId,
                  "ollama"
                >,
                turnState.resolvedProvider.configurationDigest,
              )
            : isLocalCliProviderId(turnState.resolvedProvider.id)
              ? ""
              : "ollama-local";
          roundDispatched = true;
          aiCalls += 1;
          const roundModelTier = classifyModelTierForTelemetry(
            effectiveStreamProvider.id,
            preparedRequest.model,
          );
          lastModelTier = roundModelTier;
          timing.mark("asked_ai");
          if (googleIsolatedAtEgress) {
            console.info("[google-workspace-isolation] dispatched", {
              conversationHash: googleConversationAuditHash(
                resolvedConversationId,
              ),
              model: preparedRequest.model,
              openRouterZdrEnforced:
                effectiveStreamProvider.id === "openrouter",
              providerId: effectiveStreamProvider.id,
            });
          }
          let draftedTool: { characters: number; name?: string } = {
            characters: 0,
          };
          for await (const event of streamAdapterFor(
            effectiveStreamProvider,
            policy,
            preparedRequest,
            apiKey,
            { ...effectiveStreamOptions, onToolDraft: reportToolDraft },
          )) {
            timing.mark("first_provider_event");
            if (event.type === "response.tool_call.started") {
              draftedTool = { characters: 0, name: event.name };
              reportToolDraft(draftedTool);
            } else if (event.type === "response.tool_call.arguments.delta") {
              draftedTool = {
                ...draftedTool,
                characters: draftedTool.characters + event.delta.length,
              };
              reportToolDraft(draftedTool);
            }
            if (event.type === "response.delta") {
              roundStreamedChars += event.delta.text.length;
            } else if (
              event.type === "thinking_delta" ||
              event.type === "response.tool_call.arguments.delta"
            ) {
              roundStreamedChars += event.delta.length;
            }
            if (event.type === "response.completed") {
              roundCompleted = true;
              const resolvedTier = classifyModelTierForTelemetry(
                effectiveStreamProvider.id,
                event.model || preparedRequest.model,
              );
              lastModelTier = resolvedTier;
              timing.recordTool?.(
                `ai.${resolvedTier}`,
                Math.max(0, nowMs() - attemptStartedAt),
                "ok",
              );
              if (
                pendingDeferredRouteFailure?.providerId ===
                turnState.resolvedProvider.id
              ) {
                pendingDeferredRouteFailure = undefined;
              }
              clearRouteFailure(
                turnState.resolvedProvider.id,
                event.model || request.model,
              );
              if (
                completedTurnProviderId &&
                (completedTurnProviderId !== turnState.resolvedProvider.id ||
                  completedTurnModelId !== (event.model || request.model))
              )
                mixedTurnRoutes = true;
              completedTurnProviderId = turnState.resolvedProvider.id;
              completedTurnModelId = event.model || request.model;
              runUsage.promptTokens += event.usage.promptTokens;
              runUsage.completionTokens += event.usage.completionTokens;
              if (event.usage.cacheReadTokens !== undefined) {
                runUsage.cacheReadTokens =
                  (runUsage.cacheReadTokens ?? 0) + event.usage.cacheReadTokens;
              }
              if (event.usage.cacheCreationTokens !== undefined) {
                runUsage.cacheCreationTokens =
                  (runUsage.cacheCreationTokens ?? 0) +
                  event.usage.cacheCreationTokens;
              }
              runUsage.model = event.model;
              runUsage.provider = turnState.resolvedProvider.displayName;
              const completedModelId = event.model || request.model;
              const reportedCost = getProviderReportedCostUsd(event);
              const isLocalEndpoint =
                turnState.resolvedProvider.policy.endpointProfile.dataHandling
                  .local === true;
              const eventAccounting = resolveExternalEngineAccounting(
                turnState.resolvedProvider.id,
                completedModelId,
                {
                  isLocal: isLocalEndpoint,
                  ...(reportedCost !== undefined
                    ? { actualSpendUsd: reportedCost }
                    : currentPrice
                      ? {
                          actualSpendUsd: usageCostUsd(
                            event.usage,
                            currentPrice,
                          ),
                        }
                      : {}),
                  promptTokens: event.usage.promptTokens,
                  completionTokens: event.usage.completionTokens,
                  totalTokens: event.usage.totalTokens,
                },
              );
              const completedRoundId = `${activeRunId}_r${++usageRoundSeq}`;
              let roundCostClass:
                | "local_free"
                | "provider_reported"
                | "subscription"
                | "token_estimated"
                | "unpriced" = "unpriced";
              let roundKnownUsd = 0;
              let roundEstUsd = 0;
              if (reportedCost !== undefined && !eventAccounting.knownFree) {
                providerReportedRounds += 1;
                turnKnownPaidSpendUsd += reportedCost;
                roundCostClass = "provider_reported";
                roundKnownUsd = reportedCost;
                runUsage.costUsd = turnKnownPaidSpendUsd;
              } else if (
                eventAccounting.knownFree ||
                isKnownFreeCliModel(
                  turnState.resolvedProvider.id,
                  completedModelId,
                )
              ) {
                tokenEstimatedRounds += 1;
                roundCostClass = isLocalEndpoint
                  ? "local_free"
                  : "subscription";
                runUsage.costUsd =
                  turnKnownPaidSpendUsd > 0 || unknownCostRounds === 0
                    ? turnKnownPaidSpendUsd
                    : undefined;
              } else if (currentPrice) {
                const est = usageCostUsd(event.usage, currentPrice);
                tokenEstimatedRounds += 1;
                turnKnownPaidSpendUsd += est;
                roundCostClass = "token_estimated";
                roundEstUsd = est;
                runUsage.costUsd = turnKnownPaidSpendUsd;
              } else {
                unknownCostRounds += 1;
                runUsage.costUsd =
                  turnKnownPaidSpendUsd > 0 ? turnKnownPaidSpendUsd : undefined;
              }
              if (!isPrivate) {
                try {
                  ctx.state.usageLog.recordRound({
                    attemptStatus: "completed",
                    ...(event.usage.cacheCreationTokens !== undefined
                      ? { cacheCreationTokens: event.usage.cacheCreationTokens }
                      : {}),
                    ...(event.usage.cacheReadTokens !== undefined
                      ? { cachedTokens: event.usage.cacheReadTokens }
                      : {}),
                    costClass: roundCostClass,
                    estimatedCostUsd: roundEstUsd,
                    inputTokens: event.usage.promptTokens,
                    knownCostUsd: roundKnownUsd,
                    model: completedModelId,
                    outputTokens: event.usage.completionTokens,
                    provider: turnState.resolvedProvider.displayName,
                    roundId: completedRoundId,
                    runId: activeRunId,
                  });
                } catch (error) {
                  console.warn(
                    `[usage] round not recorded (${backgroundErrorName(error)})`,
                  );
                }
              }
            } else if (event.type === "response.failed") {
              const failureText = `${event.error.code} ${event.error.message}`;
              const failureKind =
                /\b(?:401|402|403|insufficient_balance|invalid_api_key|unauthorized|authentication|billing|out of (?:usage )?credits|credits or payment limit|payment required)\b/iu.test(
                  failureText,
                )
                  ? "billing_or_auth"
                  : /\b(?:429|quota|rate.?limit|weekly limit|usage.?limit)\b/iu.test(
                        failureText,
                      )
                    ? "rate_limit"
                    : event.error.retryable ||
                        /\b(?:502|503|504|timeout|timed out|overloaded|temporar|econnreset|network)\b/iu.test(
                          failureText,
                        )
                      ? "transient"
                      : "hard";
              const failureErr = new Error(
                `${event.error.code} ${event.error.message}`,
              );
              if (isHardRouteFailureError(failureErr)) {
                recordRouteFailure(
                  turnState.resolvedProvider.id,
                  request.model,
                  failureErr,
                  streamOptions?.signal,
                );
                pendingDeferredRouteFailure = undefined;
              } else if (
                !streamOptions?.signal?.aborted &&
                !loopSignal.aborted &&
                (failureKind === "rate_limit" ||
                  event.error.code === "rate_limited" ||
                  failureKind === "transient" ||
                  failureKind === "hard")
              ) {
                pendingDeferredRouteFailure = {
                  error: failureErr,
                  model: request.model,
                  providerId: turnState.resolvedProvider.id,
                };
              }
              const shouldRecordFailure =
                failureKind !== "billing_or_auth" &&
                classifyExecutionFailureV1(failureErr).penaliseModelScorecard;
              if (shouldRecordFailure) {
                recordScorecard({
                  failureKind,
                  latencyMs: Math.max(0, nowMs() - attemptStartedAt),
                  modelId: request.model,
                  modelLabel: friendlyModelLabel(
                    turnState.resolvedProvider.id,
                    request.model,
                  ),
                  outcome: "failure",
                  providerId: turnState.resolvedProvider.id,
                  taskKind: attemptTaskKind,
                });
              }
            }
            if (
              event.type === "response.completed" &&
              options?.maxCostUsdCentsPerRun !== undefined
            ) {
              turnState.estimatedCostUsdCents +=
                estimateRuntimeScheduledCostUsdCents(
                  turnState.resolvedProvider,
                  event.usage.totalTokens,
                );
            }
            yield event;
          }
        } catch (error) {
          if (roundDispatched && !roundCompleted) {
            timing.recordTool?.(
              `ai.${lastModelTier}`,
              Math.max(0, nowMs() - attemptStartedAt),
              "error",
            );
          }
          lastProviderFailureError = error;
          if (error instanceof RollingSpendCapExceededError) {
            throw error;
          }
          const isHardBlock = isHardRouteFailureError(error);
          let isRateLimited = isRateLimitRouteError(error);
          if (isHardBlock) {
            const failureOutcome = recordRouteFailure(
              turnState.resolvedProvider.id,
              request.model,
              error,
              streamOptions?.signal,
            );
            isRateLimited = failureOutcome.isRateLimited;
            pendingDeferredRouteFailure = undefined;
          } else if (!streamOptions?.signal?.aborted && !loopSignal.aborted) {
            pendingDeferredRouteFailure = {
              error,
              model: request.model,
              providerId: turnState.resolvedProvider.id,
            };
          }
          if (!streamOptions?.signal?.aborted) {
            const errMsg =
              error instanceof Error ? error.message : String(error);
            const failureKind =
              /\b(?:401|402|403|insufficient_balance|invalid_api_key|unauthorized|authentication|billing|out of (?:usage )?credits|credits or payment limit|payment required)\b/iu.test(
                errMsg,
              )
                ? "billing_or_auth"
                : isRateLimited
                  ? "rate_limit"
                  : /\b(?:502|503|504|timeout|timed out|overloaded|temporar|econnreset|socket|network)\b/iu.test(
                        errMsg,
                      )
                    ? "transient"
                    : "hard";
            recordScorecard({
              failureKind,
              latencyMs: Math.max(0, nowMs() - attemptStartedAt),
              modelId: request.model,
              modelLabel: friendlyModelLabel(
                turnState.resolvedProvider.id,
                request.model,
              ),
              outcome: "failure",
              providerId: turnState.resolvedProvider.id,
              taskKind: attemptTaskKind,
            });
          }
          throw error;
        } finally {
          accountInterruptedRound();
        }
      },
    },
    resolveModelRoute: async (requirements, routeOptions) => {
      turnState.observedClassification = highestDataClassification([
        turnState.observedClassification,
        requirements.effectiveDataClassification,
      ]);
      const memoKey = `${buildRouteResolutionMemoKey(requirements, routeOptions)}\u001f${turnState.googleWorkspaceIsolated === true ? "gw1" : "gw0"}`;
      const cached = cachedResolvedRoute;
      const cachedExcluded =
        cached !== undefined &&
        (routeOptions?.excludedRoutes ?? []).some(
          (entry) =>
            entry.provider === cached.provider.displayName &&
            entry.model === cached.route.model,
        );
      const fitsContextWindow =
        cached !== undefined &&
        (requirements.minContextTokens === undefined ||
          cached.provider.policy.limits.maxPromptTokens >=
            requirements.minContextTokens);
      if (
        cached &&
        !cachedExcluded &&
        fitsContextWindow &&
        cached.memoKey === memoKey &&
        turnState.resolvedProvider === cached.provider
      ) {
        return {
          ...cached.route,
          reason:
            "The previously approved route remains eligible for the next bounded phase.",
        };
      }
      cachedResolvedRoute = undefined;
      let autoReason: string | undefined;
      const { configured, onlyBlockedPlans, planBlocked } =
        await rtLoadProvidersForRun(ctx, options?.scheduledReadOnly === true);
      const enforceGoogleIsolation =
        turnState.googleWorkspaceIsolated === true ||
        googleWorkspaceRoutingRequired;
      const effectiveConfigured = enforceGoogleIsolation
        ? filterGoogleWorkspaceCompliantProviders(configured)
        : configured;
      const failed = (routeOptions?.excludedRoutes ?? []).flatMap((route) => {
        const definition = configured.find(
          (candidate) => candidate.displayName === route.provider,
        );
        return definition
          ? [{ model: route.model, providerId: definition.id }]
          : [];
      });
      const previous = turnState.resolvedProvider;
      const previousFailed =
        previous !== undefined &&
        failed.some(
          (route) =>
            route.providerId === previous.id &&
            route.model === previous.policy.endpointProfile.permittedModels[0],
        );
      if (
        pendingDeferredRouteFailure &&
        failed.some(
          (route) =>
            route.providerId === pendingDeferredRouteFailure!.providerId &&
            (route.model === pendingDeferredRouteFailure!.model ||
              route.model ===
                previous?.policy.endpointProfile.permittedModels[0]),
        )
      ) {
        recordRouteFailure(
          pendingDeferredRouteFailure.providerId,
          pendingDeferredRouteFailure.model,
          pendingDeferredRouteFailure.error,
          loopSignal,
        );
        pendingDeferredRouteFailure = undefined;
      }
      const continuedProviderId = previousFailed ? undefined : previous?.id;
      const requestedRouteStr = chat.routeId ?? "auto";
      const isAutoRouteValue =
        !requestedRouteStr ||
        requestedRouteStr === "auto" ||
        requestedRouteStr.startsWith("auto:");
      const autoPresetOverride: AutoPresetTierV1 | undefined =
        requestedRouteStr === "auto:economy"
          ? "economy"
          : requestedRouteStr === "auto:maximum"
            ? "maximum"
            : requestedRouteStr === "auto:balanced"
              ? "balanced"
              : undefined;
      const autoLocalRequested = requestedRouteStr === "auto:local";
      const auto = isAutoRouteValue;
      const confidentialReasonText = (): string => {
        const fileForcedConfidential =
          inputClassification.classification !== "confidential" &&
          (conversationFiles.some(
            (file) => file.classification === "confidential",
          ) ||
            attachedImages.some(
              (image) => image.classification === "confidential",
            ));
        return inputClassification.classification === "confidential"
          ? describePromptClassificationReason(
              inputClassification.reasonCode,
              "confidential",
            )
          : fileForcedConfidential
            ? "attached confidential file"
            : "confidential workspace or tool data";
      };
      const confidentialBlockedMessage = (
        explicitProviderLabel?: string,
      ): string => {
        const reason = confidentialReasonText();
        if (explicitProviderLabel) {
          return `This message looks private (${reason}), and ${explicitProviderLabel} may not see private files yet. Allow ${explicitProviderLabel} in Models & Keys, or switch models.`;
        }
        return `This message looks private (${reason}), and no cloud model may see private files yet. Allow one in Models & Keys, or switch to a local model.`;
      };
      if (continuedProviderId === undefined && !auto && previousFailed) {
        // Explicit manual provider/model selection MUST stay locked unless the
        // owner explicitly enabled `manualFallbackAllowed` in routing settings.
        const routingPolicyV2 = ctx.state.founderState.loadRoutingPolicyV2();
        if (!routingPolicyV2.manualFallbackAllowed) {
          if (lastProviderFailureError instanceof Error) {
            throw lastProviderFailureError;
          }
          throw new TypeError(
            "The selected provider could not complete this request. Check Models & Keys or switch models.",
          );
        }
      }
      if (
        continuedProviderId === undefined &&
        (auto ||
          (previousFailed &&
            ctx.state.founderState.loadRoutingPolicyV2().manualFallbackAllowed))
      ) {
        // Auto routing (including Auto failover after a failure): try the
        // models suited to this kind of task in order, past any that failed.
        taskKind ??= classifyTurnTaskKind({
          codingSessionActive,
          hasActiveCodeWorkspace: Boolean(activeCodeWorkspace),
          prompt: chat.prompt,
          recentMessages: recentTurnMessages,
          requirements,
        });
        const taskClassification = classifyNaturalLanguageTaskV1({
          attachmentCount: conversationFiles.length + attachedImages.length,
          codingSessionActive,
          ...(chat.chatMode ? { explicitMode: chat.chatMode } : {}),
          hasImages: attachedImages.length > 0,
          hasProjectFolder: Boolean(activeCodeWorkspace),
          ...(requirements.localOnly || autoLocalRequested
            ? { localOnly: true }
            : {}),
          prompt: chat.prompt,
          readOnlyReviewTurn: reviewOnly,
          scheduledReadOnly: options?.scheduledReadOnly === true,
        });
        if (previousFailed && previous) {
          const failedModel =
            previous.policy.endpointProfile.permittedModels[0];
          const failedCategory =
            lastProviderFailureError === undefined
              ? undefined
              : classifyExecutionFailureV1(lastProviderFailureError).category;
          const shouldPenalise =
            failedCategory !== "environment_failure" &&
            failedCategory !== "insufficient_api_credit";
          if (failedModel && !isPrivate && shouldPenalise) {
            rtRecordScorecardEvent(ctx, {
              modelId: failedModel,
              modelLabel: rtFriendlyModelLabel(ctx, previous.id, failedModel),
              outcome: "retry",
              providerId: previous.id,
              taskKind,
            });
          }
        }
        const ordered = await rtOrderedAutoCandidates(
          ctx,
          taskKind,
          effectiveConfigured,
          failed,
          failedProviderIds,
          {
            ...(requestedRouteStr === "auto:custom"
              ? { approachOverride: "custom" as const }
              : {}),
            ...(autoPresetOverride ? { autoPresetOverride } : {}),
            conversationId: resolvedConversationId,
            dataClassifications: requirements.dataClassifications,
            heavyWorkflow,
            ...(requirements.localOnly || autoLocalRequested
              ? { localOnly: true }
              : {}),
            runId: options?.execution?.runId ?? requestId,
            taskClassification,
            ...(!isPrivate &&
            chat.chatMode === "ask" &&
            !codingSessionActive &&
            (requirements.effectiveDataClassification === "public" ||
              requirements.effectiveDataClassification === "internal")
              ? { explorationKey: requestId }
              : {}),
          },
        );
        const skippedCooledDown = ordered.candidates.some((entry) =>
          isCandidateCooledDown(entry, ordered.cooldownKeys),
        );
        const previousModelId =
          previous?.policy.endpointProfile.permittedModels[0];
        const previousFailedLabel =
          previousFailed && previous && previousModelId
            ? (localCliModelLabelFor(previous.id, previousModelId) ??
              previousModelId)
            : undefined;
        for (const candidate of ordered.candidates) {
          try {
            turnState.resolvedProvider = await rtResolveProvider(
              ctx,
              candidate.providerId as FounderRouteProviderId,
              requirements,
              candidate.model,
              effectiveConfigured,
            );
            if (enforceGoogleIsolation) {
              const candidateModel =
                turnState.resolvedProvider.policy.endpointProfile
                  .permittedModels[0];
              if (
                !isGoogleWorkspaceCompliantRoute({
                  endpoint:
                    turnState.resolvedProvider.policy.endpointProfile.endpoint,
                  isLocal:
                    turnState.resolvedProvider.policy.endpointProfile
                      .dataHandling.local,
                  modelId: candidateModel,
                  providerId: turnState.resolvedProvider.id,
                })
              ) {
                turnState.resolvedProvider = undefined;
                continue;
              }
              if (turnState.resolvedProvider.id === "openrouter") {
                turnState.resolvedProvider =
                  withOpenRouterGoogleWorkspaceZdrPolicy(
                    turnState.resolvedProvider,
                  );
              }
            }
            const modelLabel =
              candidate.label ??
              localCliModelLabelFor(candidate.providerId, candidate.model) ??
              candidate.model;
            autoReason = formatAutoRouteReason({
              isLocal: candidate.isLocal,
              isSubscription: candidate.isSubscription,
              mode: ordered.mode,
              modelLabel,
              exploring: candidate === ordered.explorationCandidate,
              ...autoRouteEvidence(ordered, candidate),
              ...autoRoutePreferredFallback(ordered, candidate),
              pinnedByOwner:
                ordered.pinned?.providerId === candidate.providerId &&
                ordered.pinned?.model === candidate.model,
              ...(ordered.locked === true ? { lockedByOwner: true } : {}),
              // Name the level chosen for this chat, not the app-wide setting.
              preset:
                autoPresetOverride && ordered.preset !== "local_only"
                  ? routingPresetFromAutoTier(autoPresetOverride)
                  : ordered.preset,
              ...(previousFailedLabel ? { previousFailedLabel } : {}),
              skippedCooledDown:
                skippedCooledDown &&
                !isCandidateCooledDown(candidate, ordered.cooldownKeys),
              taskKind,
            });
            break;
          } catch {
            // Not eligible for this data or these needs; try the next.
          }
        }
        if (!autoReason) {
          if (ordered.locked) {
            throw new TypeError(
              ordered.pinned
                ? lockedModelUnavailableMessage(ordered.pinned)
                : (ordered.deterministicReason ??
                    "The manually locked model is unavailable and fallback is disabled."),
            );
          }
          if (ordered.preset === "local_only") {
            throw new TypeError(LOCAL_ONLY_ROUTE_UNAVAILABLE);
          }
          if (previousFailed) {
            if (
              configured.length > 0 &&
              requirements.effectiveDataClassification === "confidential"
            ) {
              const hasOtherConfidentialBlockedProvider = configured.some(
                (definition) =>
                  definition.manualOnly !== true &&
                  !failedProviderIds.has(definition.id) &&
                  !failed.some((entry) => entry.providerId === definition.id) &&
                  !definition.policy.dataPolicy.allowedClassifications.includes(
                    "confidential",
                  ),
              );
              if (hasOtherConfidentialBlockedProvider) {
                const reason = confidentialReasonText();
                throw new TypeError(
                  sawRateLimitFailure
                    ? `This message looks private (${reason}). The approved cloud model hit its usage limit, and no other cloud model may see private files yet. Allow one in Models & Keys, or switch to a local model.`
                    : `This message looks private (${reason}), and no other cloud model may see private files yet. Allow one in Models & Keys, or switch to a local model.`,
                );
              }
            }
            if (sawRateLimitFailure) {
              throw new TypeError(
                "All your models have reached their limits for now. Add another model in Models & Keys, or try again after your limit resets.",
              );
            }
            if (
              lastProviderFailureError instanceof RollingSpendCapExceededError
            ) {
              throw lastProviderFailureError;
            }
            throw new TypeError(
              "The model failed and no other eligible model is configured.",
            );
          }
          if (configured.length === 0 && !onlyBlockedPlans) {
            throw new TypeError(NO_AI_CONNECTED_MESSAGE);
          }
          if (enforceGoogleIsolation) {
            throw new GoogleWorkspaceRouteBlockedError({
              code: "google_workspace_no_eligible_provider",
              message: GOOGLE_WORKSPACE_NO_ELIGIBLE_PROVIDER_MESSAGE,
              reason:
                "None of your configured providers meet Google Workspace data-isolation rules.",
            });
          }
          if (
            configured.length > 0 &&
            requirements.effectiveDataClassification === "confidential"
          ) {
            throw new TypeError(confidentialBlockedMessage());
          }
          if (onlyBlockedPlans) throw new TypeError(onlyBlockedPlans);
          throw new TypeError("No approved provider route is configured.");
        }
      } else {
        const requestedRoute = continuedProviderId ?? chat.routeId;
        if (
          enforceGoogleIsolation &&
          requestedRoute &&
          requestedRoute !== "auto" &&
          !requestedRoute.startsWith("auto:") &&
          !isGoogleWorkspaceCompliantRoute({
            modelId: continuedProviderId
              ? previous?.policy.endpointProfile.permittedModels[0]
              : chat.modelId,
            providerId: requestedRoute,
          })
        ) {
          const blockedModel = continuedProviderId
            ? previous?.policy.endpointProfile.permittedModels[0]
            : chat.modelId;
          console.info("[google-workspace-isolation] blocked", {
            conversationHash: googleConversationAuditHash(
              resolvedConversationId,
            ),
            ...(blockedModel ? { model: blockedModel } : {}),
            providerId: requestedRoute,
            reason: "non_compliant_provider",
          });
          const blockedMessage = formatGoogleWorkspaceBlockedMessage(
            googleBlockedProviderLabel(requestedRoute),
            requestedRoute,
            blockedModel,
          );
          throw new GoogleWorkspaceRouteBlockedError({
            code: "google_workspace_route_blocked",
            message: blockedMessage,
            providerName: googleBlockedProviderLabel(requestedRoute),
            reason: blockedMessage,
          });
        }
        const blocked = planBlocked(requestedRoute);
        if (blocked) throw new TypeError(blocked);
        let requestedModel = continuedProviderId
          ? previous?.policy.endpointProfile.permittedModels[0]
          : chat.modelId;
        if (
          continuedProviderId === undefined &&
          requestedRoute &&
          isLocalCliProviderId(requestedRoute) &&
          isSubscriptionBackedCliProvider(requestedRoute) &&
          (!requestedModel ||
            requestedModel === localCliDefaultModelFor(requestedRoute))
        ) {
          const hasActiveNativeSession = ctx.state.nativeCliSessionPool
            .listActiveSessions()
            .some(
              (active) =>
                active.providerId === requestedRoute &&
                active.conversationId === resolvedConversationId,
            );
          const claudeMcpRequested =
            requestedRoute === "claude-cli" && claudeMcpConnectorsOptIn;
          // Only treat a warm native session as blocking fast-model selection
          // when this conversation already has an active pooled session OR a
          // native interactive session will actually be opened (which requires
          // an open workspace root or Claude MCP opt-in). Everyday chats with
          // no coding folder run one-shot and MUST use the fast model tier!
          const isNativeInteractiveSession =
            !reviewOnly &&
            !isPrivate &&
            ctx.state.nativeSessionProtocolFor(requestedRoute) !== undefined &&
            (hasActiveNativeSession ||
              ((ctx.state.nativeCliSessionsEnabled ||
                options?.nativeCliSession === true) &&
                Boolean(nativeWorkspaceRoot)) ||
              claudeMcpRequested);
          const activePreset = ctx.state.founderState.loadRoutingPreset?.();
          const selectedDef = configured.find(
            (entry) => entry.id === requestedRoute,
          );
          const rawSavedCustomDefault =
            ctx.state.founderState.loadLocalCliDefaultModels?.()?.[
              requestedRoute
            ];
          const savedCustomDefault =
            typeof rawSavedCustomDefault === "string"
              ? rawSavedCustomDefault.trim()
              : "";
          const hasCustomSavedDefault =
            savedCustomDefault.length > 0 &&
            savedCustomDefault !== localCliDefaultModelFor(requestedRoute) &&
            (!selectedDef ||
              selectedDef.policy.endpointProfile.permittedModels.includes(
                savedCustomDefault,
              ));
          const priorConversationUsedStrongerModel =
            didPriorConversationUseStrongerModel(
              requestedRoute,
              selectedDef?.policy.endpointProfile.permittedModels,
            );
          const autoQuickEligible = isAutoQuickGeneralChatV1({
            ...(activePreset ? { activeRoutingPreset: activePreset } : {}),
            attachedImagesCount: attachedImages.length,
            codingSessionActive,
            conversationFilesCount: conversationFiles.length,
            effectiveChatMode,
            heavyWorkflow,
            ...(chat.intent ? { intent: chat.intent } : {}),
            ...(chat.pace ? { pace: chat.pace } : {}),
            priorTurns: precomputedRecentTurnMessages,
            priorTurnUsedStrongerModel: priorConversationUsedStrongerModel,
            prompt: chat.prompt,
            reviewOnly,
          });
          if (
            autoQuickEligible &&
            !hasCustomSavedDefault &&
            !isNativeInteractiveSession
          ) {
            const fastModel = localCliFastModelFor(
              requestedRoute,
              selectedDef?.policy.endpointProfile.permittedModels,
            );
            if (
              fastModel &&
              !failed.some(
                (entry) =>
                  entry.providerId === requestedRoute &&
                  entry.model === fastModel,
              )
            ) {
              requestedModel = fastModel;
            }
          }
        }
        try {
          turnState.resolvedProvider = await rtResolveProvider(
            ctx,
            (requestedRoute?.startsWith("auto:") ? "auto" : requestedRoute) as
              "auto" | FounderRouteProviderId | undefined,
            requirements,
            requestedModel,
            effectiveConfigured,
          );
          if (enforceGoogleIsolation) {
            const resolvedModel =
              turnState.resolvedProvider.policy.endpointProfile
                .permittedModels[0];
            if (
              !isGoogleWorkspaceCompliantRoute({
                endpoint:
                  turnState.resolvedProvider.policy.endpointProfile.endpoint,
                isLocal:
                  turnState.resolvedProvider.policy.endpointProfile.dataHandling
                    .local,
                modelId: resolvedModel,
                providerId: turnState.resolvedProvider.id,
              })
            ) {
              console.info("[google-workspace-isolation] blocked", {
                conversationHash: googleConversationAuditHash(
                  resolvedConversationId,
                ),
                ...(resolvedModel ? { model: resolvedModel } : {}),
                providerId: turnState.resolvedProvider.id,
                reason: "non_compliant_provider",
              });
              throw new TypeError(
                formatGoogleWorkspaceBlockedMessage(
                  turnState.resolvedProvider.displayName,
                  turnState.resolvedProvider.id,
                  resolvedModel,
                ),
              );
            }
            if (turnState.resolvedProvider.id === "openrouter") {
              turnState.resolvedProvider =
                withOpenRouterGoogleWorkspaceZdrPolicy(
                  turnState.resolvedProvider,
                );
            }
          }
        } catch (error) {
          if (
            requestedRoute &&
            requestedRoute !== "auto" &&
            error instanceof TypeError &&
            error.message ===
              "The selected provider is not eligible for the scoped request data." &&
            requirements.effectiveDataClassification === "confidential"
          ) {
            const selectedDef = configured.find(
              (entry) => entry.id === requestedRoute,
            );
            throw new TypeError(
              confidentialBlockedMessage(selectedDef?.displayName),
              { cause: error },
            );
          }
          throw error;
        }
      }
      if (!turnState.resolvedProvider)
        throw new TypeError("No approved provider route is configured.");
      currentPrice = await rtPriceFor(
        ctx,
        turnState.resolvedProvider,
        turnState.resolvedProvider.policy.endpointProfile.permittedModels[0] ??
          "",
      );
      const model =
        turnState.resolvedProvider.policy.endpointProfile.permittedModels[0] ??
        "deepseek-chat";
      const supportsVision = await rtSupportsVisionFor(
        ctx,
        turnState.resolvedProvider,
        model,
      );
      const identityDigest = await buildRouteIdentity(
        turnState.resolvedProvider,
        model,
      );
      const resolvedRoute: ResolvedModelRoute = {
        identityDigest,
        model,
        profileId: turnState.resolvedProvider.id,
        provider: turnState.resolvedProvider.displayName,
        reason: autoReason
          ? autoReason
          : continuedProviderId !== undefined
            ? "The previously approved route remains eligible for the next bounded phase."
            : chat.routeId &&
                chat.routeId !== "auto" &&
                !chat.routeId.startsWith("auto:")
              ? "Explicit route remains eligible for the scoped request."
              : `Auto selected the first configured profile eligible for ${requirements.effectiveDataClassification} data.`,
        supportsVision,
      };
      cachedResolvedRoute = {
        memoKey,
        provider: turnState.resolvedProvider,
        route: resolvedRoute,
      };
      return resolvedRoute;
    },
    taskEvents,
  });
  const registeredRunIds = new Set<string>();
  let startedRunIdForMetadata: string | undefined = options?.execution?.runId;
  const registerActiveRun = (activeRunId: string | undefined) => {
    if (!activeRunId) return;
    startedRunIdForMetadata ??= activeRunId;
    registeredRunIds.add(activeRunId);
    ctx.state.activeChatRuntimes.set(activeRunId, runtime);
  };
  registerActiveRun(options?.execution?.runId);
  const activeConvCount =
    (ctx.state.activeConversationRuns.get(conversationId) ?? 0) + 1;
  ctx.state.activeConversationRuns.set(conversationId, activeConvCount);

  const queue = new AsyncEventQueue<FounderChatStreamEventV1>();
  const lastDetailAt = new Map<string, number>();
  // Every event of one reply carries the run's own request id.
  let observedLoopRequestId: string | undefined;
  const eventRequestId = () => observedLoopRequestId ?? requestId;
  let lastDraftAt = 0;
  reportToolDraft = (draft) => {
    const now = Date.now();
    if (now - lastDraftAt < 500) return;
    lastDraftAt = now;
    queue.push({
      contractVersion: "2026-08-30",
      conversationId,
      draft: {
        characters: draft.characters,
        ...(draft.name ? { toolName: draft.name } : {}),
      },
      occurredAt: new Date(now).toISOString(),
      requestId: eventRequestId(),
      sequence: nextSequence(),
      taskId,
      type: "chat.tool_draft",
    });
  };
  reportStepDetail = (toolCallId, detail) => {
    const step = emittedRunningSteps.find((entry) => entry.id === toolCallId);
    const now = Date.now();
    // Twice a second is as fast as anyone reads.
    if (!step || now - (lastDetailAt.get(toolCallId) ?? 0) < 500) return;
    lastDetailAt.set(toolCallId, now);
    queue.push({
      contractVersion: "2026-08-30",
      conversationId,
      occurredAt: new Date(now).toISOString(),
      requestId: eventRequestId(),
      sequence: nextSequence(),
      taskId,
      toolProgress: {
        detail,
        id: step.id,
        label: step.label,
        phase: "running",
        round: step.round,
        status: "running",
        ...(step.toolName ? { toolName: step.toolName } : {}),
      },
      type: "chat.tool_progress",
    });
  };
  let outSequence = 1;
  const nextSequence = () => outSequence++;
  const stream = runtime.stream(
    {
      idempotencyKey: options?.execution?.attemptId ?? `chat_${requestId}`,
      inputClassification: inputClassification.classification,
      request: {
        contractVersion: "2026-08-12",
        conversationId,
        modelRoute: chat.routeId ?? "auto",
        prompt: chat.prompt,
      },
      session: rtActiveSession(ctx),
      taskId,
    },
    {
      onRunStarted: (startedRunId) => {
        registerActiveRun(startedRunId);
        options?.onRunStarted?.(startedRunId);
      },
      onThinkingDelta: (delta) => {
        if (delta.length > 0) {
          if (capturedThinking.length < 131_072) {
            capturedThinking = (capturedThinking + delta).slice(0, 131_072);
          }
          queue.push({
            content: delta,
            contractVersion: "2026-08-30",
            conversationId,
            occurredAt: new Date().toISOString(),
            requestId: eventRequestId(),
            sequence: nextSequence(),
            taskId,
            type: "chat.thinking_delta",
          });
        }
        options?.onThinkingDelta?.(delta);
      },
      signal: loopSignal,
    },
  );
  const streamIterator = stream[Symbol.asyncIterator]();

  let consumerClosed = false;
  memoryEventSink.push = (payload) => {
    if (consumerClosed) return;
    if (payload.memoryUsed && payload.memoryUsed.length > 0) {
      queue.push({
        contractVersion: "2026-08-30",
        conversationId,
        memoryUsed: payload.memoryUsed,
        occurredAt: new Date(ctx.state.now()).toISOString(),
        requestId,
        sequence: nextSequence(),
        taskId,
        type: "chat.memory_used",
      });
    }
    if (payload.memorySaved && payload.memorySaved.length > 0) {
      queue.push({
        contractVersion: "2026-08-30",
        conversationId,
        memorySaved: payload.memorySaved,
        occurredAt: new Date(ctx.state.now()).toISOString(),
        requestId,
        sequence: nextSequence(),
        taskId,
        type: "chat.memory_saved",
      });
    }
  };
  for (const queuedMemory of pendingMemoryEvents.splice(0)) {
    memoryEventSink.push(queuedMemory);
  }
  showEarlyCard = (blockText) => {
    if (consumerClosed) return;
    queue.push({
      card: blockText,
      contractVersion: "2026-08-30",
      conversationId,
      occurredAt: new Date(ctx.state.now()).toISOString(),
      requestId: eventRequestId(),
      sequence: nextSequence(),
      taskId,
      type: "chat.early_card",
    });
  };
  for (const blockText of pendingEarlyCards.splice(0)) showEarlyCard(blockText);
  let streamedResponseText = "";
  let preservedBeforeResetText = "";
  let completedNormally = false;
  const producer = (async () => {
    try {
      while (!consumerClosed) {
        const next = await streamIterator.next();
        if (next.done) break;
        const event = next.value;
        observedLoopRequestId ??= event.requestId;
        if (event.type === "chat.response_reset") {
          if (streamedResponseText.trim().length > 0) {
            preservedBeforeResetText = streamedResponseText;
          }
          streamedResponseText = "";
          timing.resetStep?.("first_useful_text");
        } else if (
          event.type === "chat.delta" &&
          typeof event.content === "string"
        ) {
          if (streamedResponseText.length === 0 && event.content.trim()) {
            preservedBeforeResetText = "";
            timing.mark("first_token");
          }
          streamedResponseText += event.content;
          const proseOnly = streamedResponseText
            .replace(
              /```(?:teyrin-weather|teyrin-gallery|teyrin-map|teyrin-bars|teyrin-chart|teyrin-cards)[\s\S]*?(?:```|$)/gu,
              "",
            )
            .trim();
          if (proseOnly.length >= 24) {
            timing.mark("first_useful_text");
          }
        }
        if (event.type === "chat.routed" && event.route) {
          capturedRoute = {
            displayName: event.route.provider,
            model: event.route.model,
            providerId: event.route.profileId,
            reason: event.route.reason,
          };
        }
        if (event.type === "chat.citation" && event.citation?.citation) {
          const c = event.citation.citation;
          if (
            c.sourceId &&
            c.locator &&
            c.title &&
            !capturedCitations.some((item) => item.sourceId === c.sourceId)
          ) {
            capturedCitations.push({
              classification: c.classification,
              locator: c.locator,
              sourceId: c.sourceId,
              title: c.title,
            });
          }
        }
        if (event.type === "chat.tool_progress" && event.toolProgress) {
          // Skip un-ID'd "proposed" progress events: "running" is emitted
          // immediately with the real toolCallId, and forwarding "proposed"
          // without an ID caused duplicate stuck "Running" cards in the UI.
          if (event.toolProgress.phase === "proposed") {
            continue;
          }
          if (event.toolProgress.phase === "running") {
            const matchedStep = takeMatchingStep(
              pendingRunningSteps,
              event.toolProgress.label,
              event.toolProgress.round,
            );
            const resolvedId =
              matchedStep?.id ??
              `step_${event.toolProgress.round}_${++syntheticStepSeq}`;
            emittedRunningSteps.push({
              id: resolvedId,
              label: event.toolProgress.label,
              round: event.toolProgress.round,
              ...(matchedStep?.name ? { toolName: matchedStep.name } : {}),
            });
            const enrichedProgress: FounderToolProgressV1 = matchedStep
              ? {
                  ...event.toolProgress,
                  ...(matchedStep.argsPreview
                    ? { argsPreview: matchedStep.argsPreview }
                    : {}),
                  id: resolvedId,
                  status: matchedStep.status,
                  toolName: matchedStep.name,
                }
              : {
                  ...event.toolProgress,
                  id: resolvedId,
                  status: "running",
                };
            queue.push({
              ...event,
              sequence: nextSequence(),
              toolProgress: enrichedProgress,
            });
            continue;
          }
          const matchedStep = takeMatchingStep(
            pendingCompletedSteps,
            event.toolProgress.label,
            event.toolProgress.round,
          );
          let resolvedId = matchedStep?.id;
          let resolvedToolName = matchedStep?.name;
          if (resolvedId) {
            const runningIdx = emittedRunningSteps.findIndex(
              (entry) => entry.id === resolvedId,
            );
            if (runningIdx >= 0) emittedRunningSteps.splice(runningIdx, 1);
          } else {
            const fallbackIdx = emittedRunningSteps.findIndex(
              (entry) =>
                entry.label === event.toolProgress!.label &&
                entry.round === event.toolProgress!.round,
            );
            const matchedRunning =
              fallbackIdx >= 0
                ? emittedRunningSteps.splice(fallbackIdx, 1)[0]
                : emittedRunningSteps.findIndex(
                      (entry) => entry.round === event.toolProgress!.round,
                    ) >= 0
                  ? emittedRunningSteps.splice(
                      emittedRunningSteps.findIndex(
                        (entry) => entry.round === event.toolProgress!.round,
                      ),
                      1,
                    )[0]
                  : emittedRunningSteps.shift();
            resolvedId =
              matchedRunning?.id ??
              `step_${event.toolProgress.round}_${++syntheticStepSeq}`;
            resolvedToolName = matchedRunning?.toolName;
          }
          const enrichedProgress: FounderToolProgressV1 = matchedStep
            ? {
                ...event.toolProgress,
                ...(matchedStep.argsPreview
                  ? { argsPreview: matchedStep.argsPreview }
                  : {}),
                ...(matchedStep.durationMs !== undefined
                  ? { durationMs: matchedStep.durationMs }
                  : {}),
                id: resolvedId,
                ...(matchedStep.outputPreview
                  ? { outputPreview: matchedStep.outputPreview }
                  : {}),
                status: matchedStep.status,
                toolName: matchedStep.name,
              }
            : {
                ...event.toolProgress,
                id: resolvedId,
                status: "completed",
                ...(resolvedToolName ? { toolName: resolvedToolName } : {}),
              };
          queue.push({
            ...event,
            sequence: nextSequence(),
            toolProgress: enrichedProgress,
          });
          continue;
        }
        if (event.type === "chat.started") {
          queue.push({
            ...event,
            routeDecision,
            sequence: nextSequence(),
          });
          continue;
        }
        if (event.type === "chat.completed") {
          if (escalationTriggered && !options?.signal?.aborted) {
            continue;
          }
          if (
            !isPrivate &&
            codingSessionActive &&
            codingVerificationTracker &&
            activeCodeWorkspace &&
            effectiveChatMode !== "ask" &&
            effectiveChatMode !== "plan" &&
            !loopSignal.aborted
          ) {
            const preEval = codingVerificationTracker.evaluate(chat.prompt);
            const needsIndependentCheck =
              preEval.hasSuccessfulEdit &&
              !preEval.hasPostEditVerification &&
              preEval.ambiguousChecksAtCurrentRevision.length > 0;
            if (needsIndependentCheck) {
              const workspaceExecTarget = rtCodeWorkspaces(ctx).executionTarget(
                activeCodeWorkspace.id,
              );
              const folderApprovalKey = hostRunApprovalKey({
                kind: "code.host_run",
                payload: { workspace: activeCodeWorkspace.id },
              });
              const isAuthorisedToRunMissing =
                workspaceExecTarget === "sandbox" ||
                (folderApprovalKey !== undefined &&
                  getAlwaysAllowedTools(ctx).includes(folderApprovalKey));
              if (isAuthorisedToRunMissing) {
                try {
                  await runAuthorisedMissingVerificationV1({
                    canOverlap:
                      rtCodeWorkspaces(ctx).executionTarget(
                        activeCodeWorkspace.id,
                      ) === "host",
                    evaluation: preEval,
                    isAuthorisedToRun: true,
                    prompt: chat.prompt,
                    ...(runDeadlineMs !== undefined
                      ? {
                          remainingRunMs: Math.max(
                            0,
                            runDeadlineMs - Date.now(),
                          ),
                        }
                      : {}),
                    runCheckCommand: async (command, runOptions) => {
                      const timeoutMs = runOptions?.timeoutMs ?? 120_000;
                      const res = await rtCodeWorkspaces(ctx).run(
                        activeCodeWorkspace.id,
                        command,
                        timeoutMs,
                        {
                          explicitTimeout: true,
                          ...(runOptions?.idleTimeoutMs !== undefined
                            ? { idleTimeoutMs: runOptions.idleTimeoutMs }
                            : {}),
                          signal: loopSignal,
                        },
                      );
                      const status =
                        res.exitCode === 0 &&
                        !res.timedOut &&
                        !res.digest?.maskedPipelineFailure
                          ? "success"
                          : "error";
                      const timeoutSeconds = Math.max(
                        1,
                        Math.round(timeoutMs / 1_000),
                      );
                      const formatted = res.timedOut
                        ? res.timeoutReason === "idle"
                          ? `Stopped after producing no output.\n${res.output}`
                          : `Stopped after ${timeoutSeconds} seconds.\n${res.output}`
                        : `Exit code ${res.exitCode}.\n${res.output}`;
                      const digest = res.digest
                        ? formatCommandFailureDigestV1(res.digest).trim()
                        : undefined;
                      return {
                        ...(digest ? { digest } : {}),
                        exitCode: res.exitCode,
                        output: formatted,
                        ...(res.signal !== undefined
                          ? { signal: res.signal }
                          : {}),
                        status,
                        timedOut: res.timedOut,
                        ...(res.timeoutReason !== undefined
                          ? { timeoutReason: res.timeoutReason }
                          : {}),
                      };
                    },
                    signal: loopSignal,
                    tracker: codingVerificationTracker,
                    ...(activeCodeWorkspaceRoot
                      ? { workspaceRoot: activeCodeWorkspaceRoot }
                      : {}),
                  });
                } catch {
                  // Keep existing unresolved verification state if independent check errors.
                }
              }
            }
          }
          const codingSnapshot = codingVerificationTracker?.snapshot(
            chat.prompt,
            {
              blockedByEnvironment:
                runtime.lastVerificationStatus === "needs_verification" &&
                /environment|missing|unavailable|not installed/iu.test(
                  runtime.lastVerificationReason ?? "",
                ),
              stoppedByUser: Boolean(options?.signal?.aborted),
            },
          );
          const completionState = codingSnapshot?.completionState;
          const codingEvaluation = codingVerificationTracker?.evaluate(
            chat.prompt,
          );
          const weakeningWarnings = codingSnapshot?.testWeakeningWarnings ?? [];
          const hasWeakeningWarnings =
            codingSessionActive && weakeningWarnings.length > 0;
          const weakeningReason = hasWeakeningWarnings
            ? describeTestWeakening(
                weakeningWarnings.map((warning) => warning.kind),
              )
            : undefined;
          const verificationStatus: ChatLoopVerificationStatusV1 | undefined =
            hasWeakeningWarnings
              ? "needs_verification"
              : codingSessionActive && codingEvaluation?.hasSuccessfulEdit
                ? codingEvaluation.hasPostEditVerification
                  ? undefined
                  : (runtime.lastVerificationStatus ?? "needs_verification")
                : runtime.lastVerificationStatus;
          const verificationReason =
            verificationStatus === undefined
              ? undefined
              : (weakeningReason ??
                runtime.lastVerificationReason ??
                codingEvaluation?.failureSummary ??
                codingEvaluation?.missingSummary ??
                (completionState && completionState !== "verified_complete"
                  ? `Completion state: ${completionState}.`
                  : undefined));
          finalVerificationStatus = verificationStatus;
          finalVerificationReason = verificationReason;
          const verificationNotice =
            verificationStatus === "needs_verification"
              ? buildNeedsVerificationDisclosureNote({
                  ...(codingEvaluation ? { evaluation: codingEvaluation } : {}),
                  ...(verificationReason !== undefined
                    ? { verificationReason }
                    : {}),
                })
              : verificationStatus
                ? formatCodingVerificationNotice(
                    verificationStatus,
                    verificationReason,
                  )
                : undefined;
          if (
            verificationNotice &&
            !streamedResponseText.includes(verificationNotice)
          ) {
            const noticeChunk =
              streamedResponseText.length > 0 &&
              !/\s$/u.test(streamedResponseText)
                ? `\n\n${verificationNotice}`
                : verificationNotice;
            streamedResponseText += noticeChunk;
            queue.push({
              content: noticeChunk,
              contractVersion: event.contractVersion,
              conversationId: event.conversationId,
              occurredAt: event.occurredAt,
              requestId: event.requestId,
              sequence: nextSequence(),
              taskId: event.taskId,
              type: "chat.delta",
            });
          }
          if (
            verificationStatus === "needs_verification" &&
            verificationNotice &&
            runtime.lastAssistantEventId
          ) {
            const targetAssistantEventId = runtime.lastAssistantEventId;
            if (!isPrivate) {
              try {
                const persistedConversation =
                  ctx.state.founderState.loadConversation(conversationId);
                const projectedAssistant = persistedConversation
                  .project(ctx.state.session.scope, conversationId)
                  .find((entry) => entry.eventId === targetAssistantEventId);
                if (projectedAssistant) {
                  const updatedContent = appendVerificationDisclosure(
                    projectedAssistant.message.content,
                    verificationNotice,
                  );
                  if (updatedContent !== projectedAssistant.message.content) {
                    persistedConversation.correctMessage(
                      ctx.state.session.scope,
                      conversationId,
                      projectedAssistant.eventId,
                      {
                        ...projectedAssistant.message,
                        content: updatedContent,
                      },
                      "Append coding verification status disclosure",
                    );
                    ctx.state.founderState.saveConversation(
                      persistedConversation,
                      conversationId,
                    );
                  }
                }
              } catch (error) {
                console.warn(
                  `[chat-run] verification disclosure not persisted (${backgroundErrorName(error)})`,
                );
              }
            } else if (ephemeralPersistence) {
              const projectedAssistant = ephemeralPersistence.conversation
                .project(ctx.state.session.scope, conversationId)
                .find((entry) => entry.eventId === targetAssistantEventId);
              if (projectedAssistant) {
                const updatedContent = appendVerificationDisclosure(
                  projectedAssistant.message.content,
                  verificationNotice,
                );
                if (updatedContent !== projectedAssistant.message.content) {
                  ephemeralPersistence.conversation.correctMessage(
                    ctx.state.session.scope,
                    conversationId,
                    projectedAssistant.eventId,
                    {
                      ...projectedAssistant.message,
                      content: updatedContent,
                    },
                    "Append coding verification status disclosure",
                  );
                }
              }
            }
          }
          if (placeGalleryPromise) {
            let galleryTimer: ReturnType<typeof setTimeout> | undefined;
            let abortListener: (() => void) | undefined;
            const galleryCard = await Promise.race([
              placeGalleryPromise,
              new Promise<undefined>((resolve) => {
                if (options?.signal?.aborted) {
                  resolve(undefined);
                  return;
                }
                abortListener = () => {
                  if (galleryTimer) clearTimeout(galleryTimer);
                  resolve(undefined);
                };
                options?.signal?.addEventListener("abort", abortListener, {
                  once: true,
                });
                galleryTimer = setTimeout(
                  () => resolve(undefined),
                  PLACE_GALLERY_COMPLETION_WAIT_MS,
                );
                galleryTimer.unref?.();
              }),
            ]).finally(() => {
              if (galleryTimer) clearTimeout(galleryTimer);
              if (abortListener) {
                options?.signal?.removeEventListener("abort", abortListener);
              }
            });
            if (galleryCard) captureRichCard(galleryCard);
          }
          if (townPlacesPromise && !options?.signal?.aborted) {
            const answerText =
              typeof event.content === "string" && event.content.trim()
                ? event.content
                : streamedResponseText;
            // A quick answer never waits long for its map.
            const mapCard = await Promise.race([
              townPlacesPromise.then(({ first, settlements, subject }) =>
                mapForAnswerV1(
                  answerText,
                  subject,
                  settlements,
                  first,
                  lookupOptions,
                ),
              ),
              delay(PLACE_MAP_COMPLETION_WAIT_MS, undefined, { ref: false }),
            ]);
            if (mapCard) captureRichCard(mapCard);
          }
          completedNormally = true;
          timing.mark("completed");
          timing.finish(true);
          if (!isPrivate && aiCalls > 0) {
            console.info("[chat-timing]", {
              aiCalls,
              durationMs: Math.max(
                0,
                Math.round(ctx.state.now() - turnStartedAt),
              ),
              fastPath: useQuickEverydayFastPath,
              modelTier: lastModelTier,
            });
          }
          const rawCompletedContent =
            typeof event.content === "string" && event.content.trim()
              ? event.content
              : undefined;
          const candidateStreamContent =
            rawCompletedContent ??
            (streamedResponseText.trim().length > 0
              ? streamedResponseText
              : undefined);
          const validCompletedCitationIds = new Set<string>();
          capturedCitations.forEach((cite, idx) => {
            if (cite.sourceId.trim()) {
              validCompletedCitationIds.add(cite.sourceId.trim());
            }
            validCompletedCitationIds.add(String(idx + 1));
            validCompletedCitationIds.add(`cite-${idx + 1}`);
          });
          const hasUnverifiedSourceTagCandidate =
            candidateStreamContent !== undefined &&
            /\[\[(?:source|cite):[^\]]+\]\]|\[source:(?:id|source_?id|<[^>]+>)\]|\bweb_[a-f0-9]{64}\b/iu.test(
              candidateStreamContent,
            );
          const degradedSearchWithoutOfficialFetch =
            webSession?.hasDegradedSearchFallback() === true &&
            (capturedCitations.length === 0 ||
              capturedCitations.every((c) =>
                isWikipediaReferenceLocatorV1(c.locator),
              ));
          const needsRichCardPass =
            capturedRichCards.length > 0 ||
            hasUnverifiedSourceTagCandidate ||
            degradedSearchWithoutOfficialFetch ||
            (candidateStreamContent !== undefined &&
              /```(?:teyrin-weather|teyrin-gallery|teyrin-map|teyrin-cards)\b/u.test(
                candidateStreamContent,
              ));
          const cleanedBaseContent =
            rawCompletedContent !== undefined
              ? ctx.state.sanitizeCliAssistantText(rawCompletedContent) ||
                rawCompletedContent
              : (typeof event.content === "string" ||
                    verificationStatus === "needs_verification" ||
                    needsRichCardPass) &&
                  streamedResponseText.trim().length > 0
                ? streamedResponseText
                : undefined;
          const contentWithVerification =
            cleanedBaseContent !== undefined
              ? verificationNotice
                ? appendVerificationDisclosure(
                    cleanedBaseContent,
                    verificationNotice,
                  )
                : cleanedBaseContent
              : verificationStatus === "needs_verification" &&
                  verificationNotice
                ? verificationNotice
                : undefined;
          const finalizeCompletedReplyText = async (
            rawText: string,
          ): Promise<string> => {
            let nextText =
              capturedRichCards.length > 0 ||
              /```(?:teyrin-weather|teyrin-gallery|teyrin-map)\b/u.test(rawText)
                ? mergeValidatedRichCardsIntoReply(rawText, capturedRichCards)
                : rawText;
            const blockedPersonalTokens = (() => {
              const memoryTexts = [
                ...capturedMemoryUsed.map((entry) => entry.text),
              ];
              try {
                for (const record of ctx.state.founderState
                  .loadMemory()
                  .indexableRecords(ctx.state.session.scope.tenantId)) {
                  if (record.naturalLanguage) {
                    memoryTexts.push(record.naturalLanguage);
                  }
                  if (record.subject?.label) {
                    memoryTexts.push(`called ${record.subject.label}`);
                  }
                }
              } catch {
                // Keep capturedMemoryUsed tokens if memory store is unavailable.
              }
              const projectNames = ctx.state.projectId
                ? [
                    ctx.state.resolveProjectName?.(ctx.state.projectId) ??
                      ctx.state.projectId,
                  ]
                : [];
              return extractPersonalBlockedTokensV1(memoryTexts, projectNames);
            })();
            nextText = await checkAnswerCardsWithPhotosV1(
              nextText,
              [
                ...capturedCitations.map(({ locator }) => locator),
                ...searchedPages.keys(),
                ...(chat.prompt.match(/https:\/\/[^\s<>"')\]]+/gu) ?? []),
              ],
              allowAnswerCardPhotos &&
                !turnState.googleWorkspaceIsolated &&
                turnState.resolvedProvider?.id !== "ollama" &&
                chat.routeId !== "auto:local" &&
                !activeCodeWorkspace &&
                !conversationFiles.length &&
                !attachedImages.length &&
                (turnState.observedClassification === "public" ||
                  turnState.observedClassification === "internal")
                ? {
                    blockedPersonalTokens,
                    isSafePhotoQuery: isSafePublicPlacePhraseV1,
                    lookupPhoto: lookupAnswerCardPhoto,
                  }
                : undefined,
            );
            nextText = sanitizeAssistantSourceTagsV1(
              nextText,
              validCompletedCitationIds,
            );
            if (
              degradedSearchWithoutOfficialFetch &&
              !/\b(?:web\s+)?search\s+is\s+limited(?:\s+right\s+now)?\b/iu.test(
                nextText,
              )
            ) {
              const officialUrl = resolveKnownOfficialVenueUrlV1(
                quickPrefetchPlan?.targetSubject ?? chat.prompt,
              );
              const linkSuffix =
                officialUrl && !nextText.includes(officialUrl)
                  ? ` Please check the official website (${officialUrl}) for live updates.`
                  : "";
              const degradedNote = `Web search is limited right now, so live details could not be verified across all sites.${linkSuffix}`;
              nextText = nextText.trim()
                ? `${nextText.trimEnd()}\n\n${degradedNote}`
                : degradedNote;
            }
            return nextText;
          };
          const cleanedCompletedContent =
            contentWithVerification !== undefined
              ? await finalizeCompletedReplyText(contentWithVerification)
              : undefined;
          if (!isPrivate && cleanedCompletedContent !== undefined) {
            rememberCardPhotosV1(
              answerCardPhotoPagesV1(cleanedCompletedContent, searchedPages),
            );
          }
          if (
            (needsRichCardPass ||
              (typeof event.content === "string" &&
                rawCompletedContent === undefined)) &&
            cleanedCompletedContent !== undefined &&
            runtime.lastAssistantEventId
          ) {
            const targetAssistantEventId = runtime.lastAssistantEventId;
            if (!isPrivate) {
              try {
                const persistedConversation =
                  ctx.state.founderState.loadConversation(conversationId);
                const projectedAssistant = persistedConversation
                  .project(ctx.state.session.scope, conversationId)
                  .find((entry) => entry.eventId === targetAssistantEventId);
                if (projectedAssistant) {
                  const mergedPersisted = cleanedCompletedContent;
                  if (mergedPersisted !== projectedAssistant.message.content) {
                    persistedConversation.correctMessage(
                      ctx.state.session.scope,
                      conversationId,
                      projectedAssistant.eventId,
                      {
                        ...projectedAssistant.message,
                        content: mergedPersisted,
                      },
                      "Attach validated rich answer cards and sanitize citations",
                    );
                    ctx.state.founderState.saveConversation(
                      persistedConversation,
                      conversationId,
                    );
                  }
                }
              } catch (error) {
                console.warn(
                  `[chat-run] rich answer cards not persisted (${backgroundErrorName(error)})`,
                );
              }
            } else if (ephemeralPersistence) {
              const projectedAssistant = ephemeralPersistence.conversation
                .project(ctx.state.session.scope, conversationId)
                .find((entry) => entry.eventId === targetAssistantEventId);
              if (projectedAssistant) {
                const mergedPersisted = cleanedCompletedContent;
                if (mergedPersisted !== projectedAssistant.message.content) {
                  ephemeralPersistence.conversation.correctMessage(
                    ctx.state.session.scope,
                    conversationId,
                    projectedAssistant.eventId,
                    {
                      ...projectedAssistant.message,
                      content: mergedPersisted,
                    },
                    "Attach validated rich answer cards and sanitize citations",
                  );
                }
              }
            }
          }
          keepOnlyMemoriesUsedInReply(
            capturedMemoryUsed,
            cleanedCompletedContent ??
              rawCompletedContent ??
              streamedResponseText,
          );
          emitMemoryTelemetry({ memoryUsed: [...capturedMemoryUsed] });
          queue.push({
            ...event,
            ...(cleanedCompletedContent !== undefined
              ? { content: cleanedCompletedContent }
              : {}),
            ...(capturedMemorySaved.length > 0
              ? { memorySaved: [...capturedMemorySaved] }
              : {}),
            ...(capturedMemoryUsed.length > 0
              ? { memoryUsed: [...capturedMemoryUsed] }
              : {}),
            routeDecision,
            ...(verificationStatus !== undefined ? { verificationStatus } : {}),
            ...(verificationReason !== undefined ? { verificationReason } : {}),
            // A coding run that stopped at a limit and wrote a handoff: the
            // app continues it automatically (bounded, and Stop halts it).
            ...(runtime.lastBudgetWrapUp !== undefined &&
            chatLoopPolicy.codingHandoff &&
            !isPrivate
              ? { autoContinue: true }
              : {}),
            // Every round has finished, so the run's tokens and cost are
            // final: show them under the reply now, not only after a reload.
            ...(runUsage.promptTokens + runUsage.completionTokens > 0
              ? {
                  usage: {
                    ...(runUsage.cacheCreationTokens !== undefined
                      ? { cacheCreationTokens: runUsage.cacheCreationTokens }
                      : {}),
                    ...(runUsage.cacheReadTokens !== undefined
                      ? { cacheReadTokens: runUsage.cacheReadTokens }
                      : {}),
                    completionTokens: runUsage.completionTokens,
                    ...(runUsage.costUsd !== undefined
                      ? { costUsd: runUsage.costUsd }
                      : {}),
                    model: runUsage.model,
                    promptTokens: runUsage.promptTokens,
                    provider: runUsage.provider,
                  },
                }
              : {}),
            sequence: nextSequence(),
          });
          continue;
        }
        queue.push({
          ...event,
          sequence: nextSequence(),
        });
      }
      queue.close();
    } catch (error) {
      if (escalationTriggered && !options?.signal?.aborted) {
        queue.close();
      } else {
        queue.fail(error);
      }
    }
  })();

  let privateAssistantText = "";
  try {
    for await (const event of queue) {
      if (isPrivate) {
        if (event.type === "chat.response_reset") {
          privateAssistantText = "";
        } else if (event.type === "chat.delta") {
          privateAssistantText += event.content;
        } else if (
          event.type === "chat.completed" &&
          !privateAssistantText &&
          typeof event.content === "string"
        ) {
          privateAssistantText = event.content;
        }
      }
      yield event;
    }
  } finally {
    options?.signal?.removeEventListener("abort", onParentSignalAbort);
    consumerClosed = true;
    await streamIterator.return?.(undefined).catch(() => undefined);
    await producer.catch(() => undefined);
    const remainingConvRuns =
      (ctx.state.activeConversationRuns.get(conversationId) ?? 1) - 1;
    if (remainingConvRuns <= 0) {
      ctx.state.activeConversationRuns.delete(conversationId);
    } else {
      ctx.state.activeConversationRuns.set(conversationId, remainingConvRuns);
    }
    commandOutputBuffer.clearRun(activeRunId);
    for (const activeRunId of registeredRunIds) {
      commandOutputBuffer.clearRun(activeRunId);
      if (ctx.state.activeChatRuntimes.get(activeRunId) === runtime) {
        ctx.state.activeChatRuntimes.delete(activeRunId);
      }
    }
    recordUnusedSteeringNotes(
      ctx,
      [...registeredRunIds],
      runtime.takeUnusedSteeringNotes(),
    );
    const handingOffToEscalation = Boolean(
      escalationTriggered && !options?.signal?.aborted,
    );
    if (startedRunIdForMetadata && !isPrivate && !handingOffToEscalation) {
      const settledToolSteps = capturedToolSteps.map((step) =>
        step.status === "running"
          ? {
              ...step,
              phase: "completed" as const,
              status: "failed" as const,
            }
          : step,
      );
      try {
        const assistantMessageId = runtime.lastAssistantEventId;
        const userMessageId = options?.execution?.userEventId;
        if (!completedNormally && assistantMessageId && !isPrivate) {
          try {
            const persistedConversation =
              ctx.state.founderState.loadConversation(conversationId);
            const projectedAssistant = persistedConversation
              .project(ctx.state.session.scope, conversationId)
              .find((entry) => entry.eventId === assistantMessageId);
            if (projectedAssistant) {
              const sanitizedInterrupted = checkAnswerCardsV1(
                projectedAssistant.message.content,
                [],
              );
              if (sanitizedInterrupted !== projectedAssistant.message.content) {
                persistedConversation.correctMessage(
                  ctx.state.session.scope,
                  conversationId,
                  projectedAssistant.eventId,
                  {
                    ...projectedAssistant.message,
                    content: sanitizedInterrupted,
                  },
                  "Strip unverified answer cards on interrupted reply",
                );
                ctx.state.founderState.saveConversation(
                  persistedConversation,
                  conversationId,
                );
              }
            }
          } catch {
            // Best-effort card sanitisation on interrupted replies.
          }
        }
        const finalAssistantTextForClaims =
          streamedResponseText ||
          preservedBeforeResetText ||
          (assistantMessageId && !isPrivate
            ? (ctx.state.founderState
                .loadConversation(conversationId)
                .project(ctx.state.session.scope, conversationId)
                .find((entry) => entry.eventId === assistantMessageId)?.message
                .content ?? "")
            : "");
        keepOnlyMemoriesUsedInReply(
          capturedMemoryUsed,
          finalAssistantTextForClaims,
        );
        const persistedCitationsWithClaims = capturedCitations.map(
          (cite, idx) => {
            if (cite.claim) return cite;
            const claim = extractCitationClaimFromReply(
              finalAssistantTextForClaims,
              cite.sourceId,
              idx,
            );
            return claim ? { ...cite, claim } : cite;
          },
        );
        ctx.state.founderState.saveChatRunMetadata(startedRunIdForMetadata, {
          ...(assistantMessageId ? { assistantMessageId } : {}),
          author: capturedAuthor,
          ...(persistedCitationsWithClaims.length > 0
            ? { citations: persistedCitationsWithClaims }
            : {}),
          ...(capturedMemorySaved.length > 0
            ? { memorySaved: [...capturedMemorySaved] }
            : {}),
          ...(capturedMemoryUsed.length > 0
            ? { memoryUsed: [...capturedMemoryUsed] }
            : {}),
          ...(capturedRoute ? { route: capturedRoute } : {}),
          ...(capturedThinking.length > 0
            ? { thinking: capturedThinking }
            : {}),
          ...(settledToolSteps.length > 0
            ? { toolSteps: settledToolSteps }
            : {}),
          ...(userMessageId ? { userMessageId } : {}),
        });
        const savedVerificationStatus =
          finalVerificationStatus ?? runtime.lastVerificationStatus;
        const savedVerificationReason =
          finalVerificationStatus !== undefined ||
          finalVerificationReason !== undefined
            ? finalVerificationReason
            : runtime.lastVerificationReason;
        rtSaveExtendedChatRunMetadata(ctx, startedRunIdForMetadata, {
          chatMode: resolvedChatMode,
          routeDecision,
          ...(savedVerificationStatus
            ? { verificationStatus: savedVerificationStatus }
            : {}),
          ...(savedVerificationReason
            ? { verificationReason: savedVerificationReason }
            : {}),
        });
      } catch (error) {
        console.warn(
          `[chat-run] metadata not saved (${backgroundErrorName(error)})`,
        );
      }
    }
    if (
      !isPrivate &&
      !handingOffToEscalation &&
      runUsage.promptTokens + runUsage.completionTokens > 0
    ) {
      persistRunUsageCheckpoint();
    }
    ctx.state.usageLog.releaseInFlight(requestId);
    timing.finish(completedNormally);
  }
  if (escalationTriggered && !options?.signal?.aborted) {
    const handoffRequestId = observedLoopRequestId ?? requestId;
    yield {
      contractVersion: "2026-08-30" as const,
      conversationId,
      occurredAt: new Date(ctx.state.now()).toISOString(),
      requestId: handoffRequestId,
      sequence: nextSequence(),
      taskId,
      type: "chat.response_reset" as const,
    };
    const escalatedRouteDecision: TaskRouteDecisionV1 = {
      ...routeDecision,
      resolvedMode: "orchestrate",
      topology: "parallel_team",
      readOnlyCeiling:
        escalationTriggered.handover.trustedIntent.readOnlyCeiling,
      reason: escalationTriggered.handover.escalationReason,
    };
    const escalatedChat: FounderChatInput = {
      ...chat,
      chatMode: "orchestrate",
    };
    if (
      escalationTriggered.evaluation.targetPipeline === "git_coding_orchestrate"
    ) {
      yield* rtStreamOrchestrateChat(ctx, {
        activeCodeWorkspace,
        chat: escalatedChat,
        conversationId,
        inputClassification: escalationTriggered.escalatedClassification,
        isPrivate,
        options,
        requestId: handoffRequestId,
        streamAdapterFor,
        taskId,
        routeDecision: escalatedRouteDecision,
        handoverV2: escalationTriggered.handover,
        skipChatStarted: true,
        initialSequence: outSequence,
      });
      return;
    }
    yield* rtStreamNonGitOrchestrateChat(ctx, {
      chat: escalatedChat,
      recentMessages: precomputedRecentTurnMessages,
      conversationId,
      inputClassification: escalationTriggered.escalatedClassification,
      isPrivate,
      options,
      requestId: handoffRequestId,
      streamAdapterFor,
      taskId,
      routeDecision: escalatedRouteDecision,
      handoverV2: escalationTriggered.handover,
      skipChatStarted: true,
      initialSequence: outSequence,
    });
    return;
  }
  if (isPrivate) {
    const committedAssistant = ephemeralPersistence
      ? ephemeralPersistence.conversation
          .project(ctx.state.session.scope, conversationId)
          .find((entry) => entry.eventId === runtime.lastAssistantEventId)
          ?.message.content
      : undefined;
    const finalAssistantText = (
      committedAssistant ?? privateAssistantText
    ).trim();
    if (finalAssistantText && !options?.signal?.aborted) {
      const turnNowIso = new Date(ctx.state.now()).toISOString();
      if (privacyMode === "incognito") {
        ctx.state.incognitoSessions.appendTurn(conversationId, {
          content: chat.prompt,
          createdAt: turnNowIso,
          ...(options?.execution?.userEventId
            ? { id: options.execution.userEventId }
            : {}),
          role: "user",
          sensitivity: inputClassification.classification,
        });
        ctx.state.incognitoSessions.appendTurn(conversationId, {
          content: finalAssistantText,
          createdAt: turnNowIso,
          ...(runtime.lastAssistantEventId
            ? { id: runtime.lastAssistantEventId }
            : {}),
          role: "assistant",
          sensitivity: turnState.observedClassification,
        });
      } else if (privacyMode === "vault") {
        if (!ctx.state.privateVault || !ctx.state.privateVault.isUnlocked()) {
          throw new PrivateVaultLockedError();
        }
        const existing = ctx.state.privateVault.getConversation(conversationId);
        const nextMessages: PrivateVaultMessageV1[] = [
          ...(existing?.messages ?? []),
          {
            content: chat.prompt,
            createdAt: turnNowIso,
            id: options?.execution?.userEventId ?? `vault_msg_${randomUUID()}`,
            role: "user",
            sensitivity: inputClassification.classification,
          },
          {
            content: finalAssistantText,
            createdAt: turnNowIso,
            id: runtime.lastAssistantEventId ?? `vault_msg_${randomUUID()}`,
            role: "assistant",
            sensitivity: turnState.observedClassification,
          },
        ];
        ctx.state.privateVault.saveConversation({
          id: conversationId,
          messages: nextMessages,
          ...(existing?.title ? { title: existing.title } : {}),
          updatedAt: turnNowIso,
        });
      }
      if (options?.execution?.runId) {
        const ephemeral = ctx.state.ephemeralExecutions.get(
          options.execution.runId,
        );
        if (ephemeral) ephemeral.status = "completed";
      }
    }
    webSession?.seal();
    options?.onUsage?.(turnState.estimatedCostUsdCents);
    return;
  }
  if (
    completedTurnProviderId &&
    completedTurnModelId &&
    !options?.signal?.aborted
  ) {
    const completedTaskKind =
      taskKind ??
      (codingSessionActive
        ? "coding"
        : classifyTask(
            chat.prompt,
            { vision: attachedImages.length > 0 },
            { hasActiveCodeWorkspace: Boolean(activeCodeWorkspace) },
          ));
    const modelLabel = rtFriendlyModelLabel(
      ctx,
      completedTurnProviderId,
      completedTurnModelId,
    );
    if (
      !isPrivate &&
      (!chat.routeId ||
        chat.routeId === "auto" ||
        chat.routeId.startsWith("auto:"))
    ) {
      ctx.state.conversationRoutes ??= new Map();
      ctx.state.conversationRoutes.set(resolvedConversationId, {
        providerId: completedTurnProviderId,
        model: completedTurnModelId,
        heavyLane: isHeavyAutoLane(completedTaskKind, heavyWorkflow),
      });
      if (ctx.state.conversationRoutes.size > 500) {
        const oldest = ctx.state.conversationRoutes.keys().next().value;
        if (oldest !== undefined) ctx.state.conversationRoutes.delete(oldest);
      }
    }
    const codingVerificationEvaluation = codingVerificationTracker?.evaluate(
      chat.prompt,
    );
    const verificationStatus =
      finalVerificationStatus ??
      (codingSessionActive && codingVerificationEvaluation?.hasSuccessfulEdit
        ? codingVerificationEvaluation.hasPostEditVerification
          ? undefined
          : (runtime.lastVerificationStatus ?? "needs_verification")
        : runtime.lastVerificationStatus);
    if (
      !isPrivate &&
      (!chat.routeId ||
        chat.routeId === "auto" ||
        chat.routeId.startsWith("auto:"))
    ) {
      ctx.state.shadowRouteLog.updateOutcome(
        options?.execution?.runId ?? requestId,
        {
          executionOutcome:
            verificationStatus !== undefined ? "failed" : "succeeded",
          ...(runUsage.costUsd !== undefined
            ? { knownCostUsd: runUsage.costUsd }
            : {}),
          latencyMs: Math.max(0, ctx.state.now() - turnStartedAt),
          ...(verificationStatus !== undefined ? { verificationStatus } : {}),
        },
      );
    }
    if (!isPrivate) {
      try {
        ctx.state.usageLog.markTaskOutcome(
          activeRunId,
          verificationStatus !== undefined ? "failed" : "succeeded",
        );
      } catch {
        // Usage task outcome update must never break turn delivery.
      }
    }
    const revision = parseModelsDevRevision(completedTurnModelId).revision;
    const baseScorecardMetrics = {
      ...(revision ? { modelRevision: revision } : {}),
      ...(runUsage.cacheReadTokens !== undefined
        ? { cacheReadTokens: runUsage.cacheReadTokens }
        : {}),
      completionTokens: runUsage.completionTokens,
      ...(runUsage.costUsd !== undefined ? { costUsd: runUsage.costUsd } : {}),
      latencyMs: Math.max(0, ctx.state.now() - turnStartedAt),
      modelId: completedTurnModelId,
      modelLabel,
      promptTokens: runUsage.promptTokens,
      providerId: completedTurnProviderId,
      taskKind: completedTaskKind,
    };
    if (codingSessionActive || isVerifiedScorecardTaskKind(completedTaskKind)) {
      const scorecardClassification = classifyCodingScorecardOutcomeV1({
        ...(codingVerificationEvaluation
          ? { evaluation: codingVerificationEvaluation }
          : {}),
        ...(verificationStatus !== undefined ? { verificationStatus } : {}),
      });
      const matchedCase =
        trialRevision &&
        !mixedTurnRoutes &&
        !isLocalCliProviderId(completedTurnProviderId) &&
        completedTaskKind === "coding" &&
        !capturedMemoryUsed.length &&
        !declinedToolCallIds.size &&
        codingVerificationEvaluation?.hasSuccessfulEdit &&
        codingVerificationEvaluation.requiredChecks.length &&
        !codingVerificationEvaluation.ambiguousChecksAtCurrentRevision.length &&
        (codingVerificationEvaluation.hasPostEditVerification ||
          codingVerificationEvaluation.hasUnresolvedFailure)
          ? {
              matchedCaseId: createHash("sha256")
                .update(
                  JSON.stringify([
                    "coding-verified-v1",
                    trialRevision,
                    chat.prompt.trim(),
                    codingVerificationEvaluation.requiredChecks,
                    codingVerificationEvaluation.requiredFullChecks,
                    runClassification,
                  ]),
                )
                .digest("hex"),
            }
          : {};
      if (scorecardClassification === "verified_failure") {
        rtRecordVerifiedScorecardOutcome(ctx, {
          ...baseScorecardMetrics,
          ...matchedCase,
          passed: false,
          verificationSource: "coding_verifier",
        });
      } else if (scorecardClassification === "verified_pass") {
        rtRecordVerifiedScorecardOutcome(ctx, {
          ...baseScorecardMetrics,
          ...matchedCase,
          passed: true,
          ...(codingVerificationEvaluation
            ? { verificationEvaluation: codingVerificationEvaluation }
            : {}),
          verificationSource: "coding_verifier",
        });
      } else {
        // Raw HTTP 200 coding completion without independent verification
        // must never inflate verified reliability.
        rtRecordScorecardEvent(ctx, {
          ...baseScorecardMetrics,
          outcome: "success",
          verificationSource: "transport_only",
          verifiedOutcome: "unverified",
        });
      }
    } else {
      const scorecardOutcome: ModelScorecardOutcomeV1 = verificationStatus
        ? "failure"
        : "success";
      rtRecordScorecardEvent(ctx, {
        ...baseScorecardMetrics,
        outcome: scorecardOutcome,
      });
    }
    if (codingSessionActive && !verificationStatus) {
      ctx.state.lastCodingRoute = {
        modelId: completedTurnModelId,
        modelLabel,
        providerId: completedTurnProviderId,
        taskKind: completedTaskKind,
      };
    }
  }
  webSession?.seal();
  options?.onUsage?.(turnState.estimatedCostUsdCents);
  const completedConvTitle = isPrivate
    ? undefined
    : ctx.state.founderState.findConversation(conversationId)?.title;
  rtAfterChatTurn(
    ctx,
    conversationId,
    contextBudgetTokens,
    chat.prompt,
    turnState.observedClassification,
    effectiveExcludeMemory || turnState.googleWorkspaceIsolated === true,
    completedConvTitle,
    options?.scheduledReadOnly === true,
  );
}

const TEST_WEAKENING_LABELS: Readonly<Record<string, string>> = {
  deleted_assertion: "a check was removed from a test",
  focused_test: "a test was set to run on its own",
  placeholder_assertion: "a test check always passes",
  skipped_test: "a test is now skipped",
};

/** What changed in the tests, in words the owner can act on. */
export function describeTestWeakening(kinds: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const found = [...counts]
    .slice(0, 3)
    .map(([kind, count]) => {
      const label = TEST_WEAKENING_LABELS[kind] ?? "a test was changed";
      return count > 1 ? `${label} (${count} times)` : label;
    })
    .join("; ");
  return `Tests may have been weakened: ${found}. Review the test changes before accepting this.`;
}

export function buildNeedsVerificationDisclosureNote(input: {
  readonly evaluation?: CodingVerificationEvaluationV1;
  readonly verificationReason?: string;
}): string {
  const { evaluation, verificationReason } = input;
  const parts: string[] = [];
  if (evaluation?.failureSummary) {
    parts.push(`failing checks: ${evaluation.failureSummary}`);
  }
  if (evaluation?.missingSummary) {
    parts.push(`missing required checks: ${evaluation.missingSummary}`);
  }
  if (parts.length > 0 && evaluation) {
    const heading = evaluation.hasUnresolvedFailure
      ? "Some checks did not pass after the last edit"
      : "Not every check ran after the last edit";
    return `[Needs verification: ${heading} — ${parts.join("; ")}. Do not treat this run as fully verified until those checks pass.]`;
  }
  return formatCodingVerificationNotice(
    "needs_verification",
    verificationReason,
  );
}

export function appendVerificationDisclosure(
  text: string,
  notice: string,
): string {
  const trimmedNotice = notice.trim();
  if (trimmedNotice.length === 0) return text;
  if (text.includes(trimmedNotice)) return text;
  if (text.length === 0) return trimmedNotice;
  return /\s$/u.test(text)
    ? `${text}${trimmedNotice}`
    : `${text}\n\n${trimmedNotice}`;
}

function cleanProviderUtf8Text(text: string): string {
  const withoutNull = text.includes("\u0000")
    ? text.replaceAll("\u0000", "")
    : text;
  const wellFormed =
    typeof (withoutNull as { toWellFormed?: () => string }).toWellFormed ===
    "function"
      ? (withoutNull as { toWellFormed: () => string }).toWellFormed()
      : withoutNull;
  return wellFormed;
}

/**
 * Ensures every `tool_result` block sent to an upstream model provider has
 * non-empty, well-formed UTF-8 content without mutating the canonical
 * `ModelRequest`. Prevents strict providers (DeepSeek, AllModels, OpenRouter,
 * Anthropic) from returning HTTP 400 after a failed or empty tool call.
 */
export function sanitizeProviderToolResultMessages(
  request: ModelRequest,
): ModelRequest {
  const withoutInlineDataImages = sanitizeModelRequestInlineDataImages(request);
  let changed = false;
  const nextMessages = withoutInlineDataImages.messages.map((message) => {
    if (message.role !== "tool") return message;
    let messageChanged = false;
    const nextContent = message.content.map((block) => {
      if (block.type !== "tool_result") return block;
      const cleaned = cleanProviderUtf8Text(block.content);
      const hasImages = Array.isArray(block.images) && block.images.length > 0;
      const safeText =
        cleaned.trim().length > 0
          ? cleaned
          : hasImages
            ? `Image returned by tool ${block.name}.`
            : block.status === "error"
              ? `Tool ${block.name} could not complete this request.`
              : `Tool ${block.name} returned no text output.`;
      if (safeText === block.content) return block;
      messageChanged = true;
      return { ...block, content: safeText };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content: nextContent };
  });
  return changed
    ? { ...withoutInlineDataImages, messages: nextMessages }
    : withoutInlineDataImages;
}

/**
 * Whether a turn asks for changes (files written, code changed, a project
 * set up) rather than only an answer.
 */
export function turnWantsChanges(input: {
  readonly domain: TaskRouteDecisionV1["domain"];
  readonly prompt: string;
  readonly recentMessages: readonly ToolProfileRecentMessageV1[];
  readonly requestedMode: FounderChatInput["chatMode"];
  readonly codingSessionActive: boolean;
}): boolean {
  if (input.requestedMode === "build") return true;
  if (input.domain === "coding") return true;
  const intent = analyzeConversationTurnIntent({
    codingSessionActive: input.codingSessionActive,
    prompt: input.prompt,
    recentMessages: input.recentMessages,
  });
  if (intent.hasCodingIntent || intent.hasFileWriteIntent) {
    return true;
  }
  if (input.domain === "research") {
    return false;
  }
  if (input.domain === "documents") {
    const isInteractiveSingleFileEdit =
      intent.detectedFollowUpIntent === "document" ||
      /\b(?:edit|update|revise|modify|patch|fix|shorten|expand|polish|rewrite|proofread|add\s+a\s+slide)\b/iu.test(
        input.prompt,
      );
    if (isInteractiveSingleFileEdit) return true;
    if (OFFICE_MULTI_ARTIFACT_REQUEST.test(input.prompt)) {
      return false;
    }
    if (input.requestedMode === "orchestrate") {
      return false;
    }
    return intent.hasDocumentIntent;
  }
  return intent.hasDocumentIntent;
}
