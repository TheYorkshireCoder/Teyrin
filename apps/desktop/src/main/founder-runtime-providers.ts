import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, utimes } from "node:fs/promises";

import { writePrivateFile } from "./private-files.js";
import { providerSetup } from "./provider-sign-in.js";
import {
  type ModelQualificationRecordV1,
  rollbackQualificationV1,
} from "./model-qualification.js";
import { join } from "node:path";
import {
  type ExternalRoutingPriorsStatusViewV1,
  ExternalRoutingPriorsStoreV1,
} from "./external-routing-priors.js";
import type {
  ChatToolExecutionMetadataV1,
  TrustedChatToolResultV1,
} from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type {
  DataClassification,
  EvidencePlanDecisionV1,
  JsonObject,
  ModelEvent,
  ModelExecutionPolicyV2,
  ModelRequest,
  ResearchEvidence,
  ResearchProviderKind,
  ThinkingContentBlock,
  WebSearchOptionsV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};
import type * as ResearchFabricModule from "@teyrin/research-fabric" with {
  "resolution-mode": "import",
};
import {
  type PreparedEvidencePlan,
  approvePreparedEvidencePlan,
  prepareEvidencePlan,
} from "./evidence-planner.js";
import { mayRunWhileAway } from "./external-engine-accounting.js";
import { sanitizeModelRequestInlineDataImages } from "./rich-answer-cards.js";
import {
  type ConfidentialOptInProviderId,
  LOCAL_CLI_PROVIDER_IDS,
  type RuntimeProviderDefinition,
  createLocalCliProviderDefinition,
  isConfidentialOptInProviderId,
  isFounderRouteProviderId,
  isLocalCliProviderId,
  isValidLocalCliModelSlug,
  localCliDefaultModelFor,
  localCliDisplayNameFor,
  localCliGuidanceFor,
  localCliModelsFor,
  withRuntimeConfidentialCloudOptIn,
} from "./local-cli-providers.js";
import {
  type CatalogueModelViewV1,
  type CatalogueSearchPageV1,
  type CatalogueViewV1,
  ModelCatalogueStore,
} from "./model-catalogue-store.js";
import {
  type AutoRoutingModeV1,
  type ModelQualityTier,
  type RoutingPresetV1,
  inferModelTier,
  isAutoRoutingMode,
  isRoutingPreset,
  isAutoRoute,
} from "./model-routes.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  CLOUD_FOUNDER_PROVIDER_IDS,
  CREDENTIALLED_PROVIDER_IDS,
  type CloudFounderProviderId,
  type CredentialledProviderId,
  type FounderProviderDefinition,
  type FounderProviderId,
  type GenericProviderConfigurationV1,
  assertGenericProviderConfiguration,
  createGenericProviderDefinitionFromConfiguration,
  createOllamaProviderDefinition,
  createOpenRouterDevelopmentProviderDefinition,
  createOpenRouterProviderDefinition,
  createPlanProviderDefinition,
  PLAN_MODEL_LABELS,
  providerGuidanceFor,
} from "./provider-profiles.js";
import { OPENROUTER_ROUTER_LABELS } from "./free-models.js";
import {
  type WebResearchQueryConfirmationV1,
  WebResearchSessionError,
  WebResearchSessionV1,
} from "./web-research-session.js";
import {
  assertFounderChatInput,
  catalogueFilters,
  cataloguePageFilters,
  isRecord,
  toFounderEvidence,
} from "./founder-runtime-helpers.js";
import { rtProjectSettingsStore } from "./founder-runtime-integrations.js";
import { rtClearProviderCooldown } from "./founder-runtime-routing.js";
import {
  fitCompatPromptTextToTokenLimit,
  fitModelRequestToPromptTokenLimit,
  parseOllamaBridgeToolCalls,
  selectReviewModels,
} from "./founder-runtime-routing-helpers.js";
import {
  CATALOGUE_CHECK_MS,
  type AutomationsBlockedByV1,
  CATALOGUE_REFRESH_AHEAD_MS,
  CATALOGUE_WAIT_MS,
  CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR,
  type FounderChatEvidenceSource,
  type FounderChatInput,
  type FounderConfidentialCloudAccessState,
  type FounderDevelopmentModelBindingV1,
  type FounderProviderState,
  type FounderRuntimeContext,
  type FounderWebResearchState,
  OLLAMA_DISCOVERY_TIMEOUT_MS,
  OLLAMA_DISCOVERY_TTL_MS,
  PROVIDER_MODELS_REFRESH_MS,
  WEB_SESSION_MAX_MS,
  planBlockedWhileAwayMessage,
} from "./founder-runtime-types.js";
import {
  type ProviderFailureDiagnosticV1,
  classifyProviderFailure,
  recordChatFailure,
} from "./chat-diagnostics.js";
import { RollingSpendCapExceededError } from "./usage-log.js";
import type { FounderDesktopRuntime } from "./founder-runtime.js";

export function getWebResearchState(
  ctx: FounderRuntimeContext,
): FounderWebResearchState {
  return {
    configuredProfiles: rtKnownResearchProfiles(ctx)
      .filter((profile) => profile.configured)
      .map((profile) => profile.id),
    preference: ctx.state.founderState.loadWebResearchPreference(),
  };
}

export function setWebResearchPreference(
  ctx: FounderRuntimeContext,
  input: unknown,
): FounderWebResearchState {
  if (input !== "ask" && input !== "automatic" && input !== "off") {
    throw new TypeError("Web research preference is invalid.");
  }
  ctx.state.founderState.saveWebResearchPreference(input);
  return ctx.runtime.getWebResearchState();
}

export function prepareChatEvidence(
  ctx: FounderRuntimeContext,
  input: unknown,
): PreparedEvidencePlan {
  const rawChat = assertFounderChatInput(input);
  const activeProjectSettings =
    (rawChat.privacyMode ?? "standard") === "standard" && ctx.state.projectId
      ? rtProjectSettingsStore(ctx).get(ctx.state.projectId)
      : undefined;
  const chat: FounderChatInput = (() => {
    if (
      !activeProjectSettings?.preferredModelId ||
      rawChat.modelId ||
      !isAutoRoute(rawChat.routeId)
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
  const research = ctx.runtime.getWebResearchState();
  return prepareEvidencePlan({
    configuredResearchProfiles: research.configuredProfiles,
    classification: chat.sensitivity,
    intent: chat.intent ?? "work",
    preference: research.preference,
    prompt: chat.prompt,
    requestedResearchProfile: chat.researchProviderId,
  });
}

/**
 * Plans public-web evidence for a confidential coding turn. The private
 * code stays out of the query: the plan is made from the prompt wording
 * alone (still blocked if the wording itself is confidential or restricted),
 * and every query the model later writes is checked again before it leaves.
 */
export function rtPrepareConfidentialCodingEvidence(
  ctx: FounderRuntimeContext,
  input: unknown,
): PreparedEvidencePlan {
  const rawChat = assertFounderChatInput(input);
  const activeProjectSettings =
    (rawChat.privacyMode ?? "standard") === "standard" && ctx.state.projectId
      ? rtProjectSettingsStore(ctx).get(ctx.state.projectId)
      : undefined;
  const chat: FounderChatInput = (() => {
    if (
      !activeProjectSettings?.preferredModelId ||
      rawChat.modelId ||
      !isAutoRoute(rawChat.routeId)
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
  const research = ctx.runtime.getWebResearchState();
  return prepareEvidencePlan({
    configuredResearchProfiles: research.configuredProfiles,
    classification:
      chat.sensitivity === "restricted"
        ? "restricted"
        : chat.sensitivity === "confidential"
          ? "confidential"
          : "internal",
    intent: chat.intent ?? "work",
    preference: research.preference,
    prompt: chat.prompt,
    requestedResearchProfile: chat.researchProviderId,
  });
}

/**
 * Executes only a main-prepared public-evidence plan. Callers cannot supply a
 * replacement query, so repository, workspace, connector and memory evidence
 * cannot be appended at this boundary.
 */
export async function searchPreparedPublicEvidence(
  ctx: FounderRuntimeContext,
  prepared: PreparedEvidencePlan,
  taskId: string,
  signal?: AbortSignal,
): Promise<readonly FounderChatEvidenceSource[]> {
  if (
    prepared.decision.publicWeb !== "search" ||
    !prepared.query ||
    !prepared.decision.researchProfileId
  ) {
    return [];
  }
  const evidence = await rtSearchResearch(
    ctx,
    prepared.query,
    taskId,
    prepared.decision.researchProfileId as ResearchProviderKind,
    prepared.decision,
    signal,
  );
  return evidence.map((item) => ({
    ...item,
    citation: {
      ...item.citation,
      citationClass: "search" as const,
    },
  }));
}

export async function listLocalClis(
  ctx: FounderRuntimeContext,
  refresh = false,
): Promise<readonly ModelFabricModule.LocalCliDetectionV1[]> {
  const detected = await ctx.state.localCliDetector.detect(refresh === true);
  const defaultModels = ctx.state.founderState.loadLocalCliDefaultModels();
  const disabledSet = new Set(ctx.state.founderState.loadDisabledProviders());
  const onboarding = ctx.state.founderState.loadOnboardingState();
  return detected.map((cli) => {
    // Left out of setup means Teyrin won't use it, so its switch must say so.
    const leftOut =
      cli.id !== "opencode-cli" &&
      cli.authStatus === "authenticated" &&
      onboarding.completed &&
      !onboarding.approvedProviders.includes(cli.id);
    const configuredDefault = defaultModels[cli.id];
    const defaultModel = localCliDefaultModelFor(cli.id);
    const models = localCliModelsFor(cli.id, configuredDefault, cli.models).map(
      (entry) => ({
        contextTokens: entry.contextTokens,
        id: entry.id,
        ...(entry.isDefault ? { isDefault: true } : {}),
        label: entry.label,
        tier: entry.tier,
      }),
    );
    const nativeSessionProtocol =
      cli.nativeSessionProtocol ?? ctx.state.nativeSessionProtocolFor(cli.id);
    const supportsNativeSession =
      cli.supportsNativeSession ?? nativeSessionProtocol !== undefined;
    return {
      ...cli,
      ...providerSetup(cli.id, cli.installed),
      ...(configuredDefault
        ? { configuredDefaultModel: configuredDefault }
        : {}),
      defaultModel,
      ...(disabledSet.has(cli.id) || leftOut ? { disabled: true } : {}),
      models,
      ...(nativeSessionProtocol ? { nativeSessionProtocol } : {}),
      supportsNativeSession,
    };
  });
}

export function listActiveCliSessions(
  ctx: FounderRuntimeContext,
): readonly ModelFabricModule.NativeCliActiveSessionViewV1[] {
  return ctx.state.nativeCliSessionPool.listActiveSessions();
}

export async function closeCliSession(
  ctx: FounderRuntimeContext,
  sessionKey?: string,
): Promise<{
  readonly closed: number;
  readonly sessions: readonly ModelFabricModule.NativeCliActiveSessionViewV1[];
}> {
  if (sessionKey !== undefined) {
    if (
      typeof sessionKey !== "string" ||
      sessionKey.trim().length === 0 ||
      sessionKey.length > 512
    ) {
      throw new TypeError("CLI session key is invalid.");
    }
    const closed = (await ctx.state.nativeCliSessionPool.closeSession(
      sessionKey.trim(),
    ))
      ? 1
      : 0;
    return {
      closed,
      sessions: ctx.state.nativeCliSessionPool.listActiveSessions(),
    };
  }
  const before = ctx.state.nativeCliSessionPool.size;
  await ctx.state.nativeCliSessionPool.closeAll();
  return {
    closed: before,
    sessions: ctx.state.nativeCliSessionPool.listActiveSessions(),
  };
}

const CLAUDE_CLI_MCP_SETTINGS_TABLE = "founder.settings_v1";
const CLAUDE_CLI_MCP_SETTINGS_RESOURCE_ID = "claude-cli-mcp-connectors";

export interface FounderClaudeCliMcpStatusV1 {
  readonly cliInstalled: boolean;
  readonly complianceNotice: string;
  readonly connectors: readonly ModelFabricModule.ClaudeCliMcpConnectorInfoV1[];
  readonly enabled: boolean;
  readonly error?: string;
}

/**
 * Reads the owner's strictly opt-in Claude CLI MCP connectors flag from
 * encrypted local state (`founder.settings_v1` / `"claude-cli-mcp-connectors"`).
 * Always fails closed to `false`.
 */
export function rtIsClaudeCliMcpEnabled(ctx: FounderRuntimeContext): boolean {
  try {
    const stored = ctx.state.localState.readCurrent<unknown>(
      CLAUDE_CLI_MCP_SETTINGS_TABLE,
      ctx.state.session.scope,
      CLAUDE_CLI_MCP_SETTINGS_RESOURCE_ID,
    )?.payload;
    if (isRecord(stored) && typeof stored["enabled"] === "boolean") {
      return stored["enabled"];
    }
  } catch {
    // Fail closed to disabled (opt-in required).
  }
  return false;
}

/**
 * Returns the opt-in status, Anthropic compliance notice, and safe read-only
 * metadata for local Claude Code CLI MCP connectors (`claude mcp list`).
 */
export async function rtGetClaudeCliMcpStatus(
  ctx: FounderRuntimeContext,
  discoveryOptions?: ModelFabricModule.ListLocalClaudeCliMcpConnectorsOptionsV1,
): Promise<FounderClaudeCliMcpStatusV1> {
  const enabled = rtIsClaudeCliMcpEnabled(ctx);
  const {
    CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    listLocalClaudeCliMcpConnectors,
  } = await import("@teyrin/model-fabric");
  const discovery = await listLocalClaudeCliMcpConnectors(discoveryOptions);
  return {
    cliInstalled: discovery.cliInstalled,
    complianceNotice: CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    connectors: discovery.connectors,
    enabled,
    ...(discovery.error ? { error: discovery.error } : {}),
  };
}

/**
 * Updates the owner's opt-in flag for local Claude Code CLI MCP connectors in
 * `founder.settings_v1` / `"claude-cli-mcp-connectors"`, recycles idle pooled
 * Claude CLI sessions so the updated flag takes effect immediately, and returns
 * fresh read-only connector status.
 */
export async function rtSetClaudeCliMcpEnabled(
  ctx: FounderRuntimeContext,
  enabled: unknown,
  discoveryOptions?: ModelFabricModule.ListLocalClaudeCliMcpConnectorsOptionsV1,
): Promise<FounderClaudeCliMcpStatusV1> {
  if (typeof enabled !== "boolean") {
    throw new TypeError("Claude CLI MCP connectors setting must be a boolean.");
  }
  ctx.state.localState.transaction((transaction) => {
    transaction.replaceCurrent({
      payload: {
        enabled,
        updatedAt: new Date(ctx.state.now()).toISOString(),
        version: 1,
      },
      resourceId: CLAUDE_CLI_MCP_SETTINGS_RESOURCE_ID,
      scope: ctx.state.session.scope,
      table: CLAUDE_CLI_MCP_SETTINGS_TABLE,
    });
  });
  for (const active of ctx.state.nativeCliSessionPool.listActiveSessions()) {
    if (active.providerId === "claude-cli" && !active.activeTurn) {
      await ctx.state.nativeCliSessionPool.closeSession(active.sessionKey);
    }
  }
  return rtGetClaudeCliMcpStatus(ctx, discoveryOptions);
}

export async function discoverLocalModels(
  ctx: FounderRuntimeContext,
  refresh = false,
): Promise<ModelFabricModule.LocalModelsDiscoveryResultV1> {
  if (refresh) {
    ctx.state.ollamaDiscovery = undefined;
    ctx.state.localModelsDiscoveryCache = undefined;
  }
  const cached = ctx.state.localModelsDiscoveryCache;
  if (
    !refresh &&
    cached &&
    ctx.state.now() - cached.at < OLLAMA_DISCOVERY_TTL_MS
  ) {
    return cached.value;
  }
  const { discoverLocalModels } = await import("@teyrin/model-fabric");
  const externalStorageRoot =
    ctx.state.localResources.getExternalStoragePolicy().externalRootPath;
  const value = await discoverLocalModels(
    externalStorageRoot ? { externalStorageRoot } : undefined,
  );
  ctx.state.localModelsDiscoveryCache = { at: ctx.state.now(), value };
  return value;
}

export function getLocalCliDefaultModels(
  ctx: FounderRuntimeContext,
): Readonly<Record<string, string>> {
  return ctx.state.founderState.loadLocalCliDefaultModels();
}

export async function setLocalCliDefaultModel(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<readonly ModelFabricModule.LocalCliDetectionV1[]> {
  if (!isRecord(input)) {
    throw new TypeError("Local CLI default model update is invalid.");
  }
  for (const key of Object.keys(input)) {
    if (key !== "model" && key !== "providerId") {
      throw new TypeError(
        "Local CLI default model update contains an unsupported field.",
      );
    }
  }
  const providerId = input["providerId"];
  const rawModel = input["model"];
  if (!isLocalCliProviderId(providerId)) {
    throw new TypeError("Local CLI provider is invalid.");
  }
  const next = { ...ctx.state.founderState.loadLocalCliDefaultModels() };
  const defaultSentinel = localCliDefaultModelFor(providerId);
  if (
    rawModel === null ||
    rawModel === undefined ||
    rawModel === "" ||
    rawModel === defaultSentinel
  ) {
    delete next[providerId];
  } else if (isValidLocalCliModelSlug(rawModel)) {
    next[providerId] = rawModel;
  } else {
    throw new TypeError("Local CLI model identifier is invalid.");
  }
  ctx.state.founderState.saveLocalCliDefaultModels(next);
  return ctx.runtime.listLocalClis(false);
}

export function getRoutingConfig(ctx: FounderRuntimeContext) {
  const policy = ctx.state.founderState.loadRoutingPolicyV2();
  return {
    ...policy,
    shadowSummary: ctx.state.shadowRouteLog.summary(),
  };
}

export function setRoutingConfig(ctx: FounderRuntimeContext, input: unknown) {
  if (!isRecord(input)) {
    throw new TypeError("Routing configuration update must be an object.");
  }
  const patch: Record<string, unknown> = {};
  if (
    input["approach"] === "auto" ||
    input["approach"] === "manual" ||
    input["approach"] === "custom"
  ) {
    patch["approach"] = input["approach"];
  }
  if (
    input["preset"] === "economy" ||
    input["preset"] === "balanced" ||
    input["preset"] === "maximum"
  ) {
    patch["preset"] = input["preset"];
  }
  if (typeof input["manualFallbackAllowed"] === "boolean") {
    patch["manualFallbackAllowed"] = input["manualFallbackAllowed"];
  }
  if (typeof input["shadowModeEnabled"] === "boolean") {
    patch["shadowModeEnabled"] = input["shadowModeEnabled"];
  }
  if (isRecord(input["customRoles"])) {
    patch["customRoles"] = input["customRoles"];
  }
  if (Array.isArray(input["customFallbacks"])) {
    patch["customFallbacks"] = input["customFallbacks"];
  }
  if ("manualSelection" in input) {
    const manual = input["manualSelection"];
    if (manual === null || manual === undefined) {
      patch["manualSelection"] = undefined;
    } else if (
      isRecord(manual) &&
      typeof manual["providerId"] === "string" &&
      manual["providerId"].trim().length > 0 &&
      typeof manual["model"] === "string" &&
      manual["model"].trim().length > 0
    ) {
      patch["manualSelection"] = {
        model: manual["model"].trim().slice(0, 160),
        providerId: manual["providerId"].trim().slice(0, 64),
      };
    } else {
      throw new TypeError(
        "Manual selection must specify providerId and model, or null to clear.",
      );
    }
  }
  ctx.state.founderState.saveRoutingPolicyV2(patch);
  return getRoutingConfig(ctx);
}

export function listQualificationRecords(ctx: FounderRuntimeContext) {
  return ctx.state.founderState.loadRoutingPolicyV2()
    .qualificationRecords as unknown as readonly ModelQualificationRecordV1[];
}

export function rollbackQualification(
  ctx: FounderRuntimeContext,
  input: unknown,
) {
  if (!isRecord(input)) {
    throw new TypeError("Qualification rollback input must be an object.");
  }
  const providerId =
    typeof input["providerId"] === "string" ? input["providerId"].trim() : "";
  const modelId =
    typeof input["modelId"] === "string" ? input["modelId"].trim() : "";
  const reason =
    typeof input["reason"] === "string" && input["reason"].trim().length > 0
      ? input["reason"].trim()
      : "Manual qualification rollback requested by owner.";
  if (!providerId || !modelId) {
    throw new TypeError(
      "Qualification rollback requires providerId and modelId.",
    );
  }
  const policy = ctx.state.founderState.loadRoutingPolicyV2();
  const records =
    policy.qualificationRecords as unknown as readonly ModelQualificationRecordV1[];
  const idx = records.findIndex(
    (entry) => entry.providerId === providerId && entry.modelId === modelId,
  );
  if (idx < 0) {
    return { found: false as const, records };
  }
  const rolled = rollbackQualificationV1(records[idx]!, {
    at: new Date(ctx.state.now()).toISOString(),
    reason,
  });
  const nextRecords = [...records];
  nextRecords[idx] = rolled.record;
  ctx.state.founderState.saveRoutingPolicyV2({
    qualificationRecords: nextRecords as unknown as readonly Record<
      string,
      unknown
    >[],
  });
  return {
    found: true as const,
    record: rolled.record,
    records: nextRecords,
    ...(rolled.restoredTarget ? { restoredTarget: rolled.restoredTarget } : {}),
  };
}

export function getRoutingPreset(ctx: FounderRuntimeContext): RoutingPresetV1 {
  return ctx.state.founderState.loadRoutingPreset();
}

export async function setRoutingPreset(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<ReturnType<FounderDesktopRuntime["getRouteTableState"]>> {
  const preset = isRecord(input) ? input["preset"] : input;
  if (!isRoutingPreset(preset)) {
    throw new TypeError("Auto routing preset is invalid.");
  }
  ctx.state.founderState.saveRoutingPreset(preset);
  return ctx.runtime.getRouteTableState();
}

export function getAutoRoutingMode(
  ctx: FounderRuntimeContext,
): AutoRoutingModeV1 {
  return ctx.state.founderState.loadAutoRoutingMode();
}

export async function setAutoRoutingMode(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<ReturnType<FounderDesktopRuntime["getRouteTableState"]>> {
  const mode = isRecord(input) ? input["mode"] : input;
  if (!isAutoRoutingMode(mode)) {
    throw new TypeError("Auto routing mode is invalid.");
  }
  ctx.state.founderState.saveAutoRoutingMode(mode);
  return ctx.runtime.getRouteTableState();
}

export async function setProviderDefaultModel(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderProviderState> {
  if (!isRecord(input)) {
    throw new TypeError("Provider default model update is invalid.");
  }
  const providerId = input["providerId"];
  const rawModel = input["model"];
  if (!isFounderRouteProviderId(providerId)) {
    throw new TypeError("Provider identifier is invalid.");
  }
  if (isLocalCliProviderId(providerId)) {
    await setLocalCliDefaultModel(ctx, {
      model: rawModel === "" ? null : rawModel,
      providerId,
    });
    return ctx.runtime.getProviderState();
  }
  const next = { ...ctx.state.founderState.loadProviderDefaultModels() };
  if (rawModel === null || rawModel === undefined || rawModel === "") {
    delete next[providerId];
    ctx.state.founderState.saveProviderDefaultModels(next);
    return ctx.runtime.getProviderState();
  }
  if (typeof rawModel !== "string" || !rawModel.trim()) {
    throw new TypeError("Model identifier is invalid.");
  }
  const profiles = await rtKnownProviderProfiles(ctx);
  const profile = profiles.find((entry) => entry.id === providerId);
  if (!profile || !profile.models.includes(rawModel)) {
    throw new TypeError(
      `${rawModel} is not an available model for ${profile?.provider ?? providerId}.`,
    );
  }
  next[providerId] = rawModel;
  ctx.state.founderState.saveProviderDefaultModels(next);
  if (providerId === "openrouter") {
    const view = await rtCatalogueStore(ctx)
      .view()
      .catch(() => undefined);
    if (view && view.selectedModelIds.includes(rawModel)) {
      await rtCatalogueStore(ctx)
        .setExcludedModels(view.excludedModelIds ?? [], rawModel)
        .catch(() => undefined);
    }
  }
  return ctx.runtime.getProviderState();
}

const LIVE_DISCOVERABLE_PROVIDER_IDS = new Set<string>([
  "alibaba",
  "allmodels",
  "anthropic",
  "deepseek",
  "google",
  "minimax",
  "mistral",
  "nvidia",
  "openai",
]);

interface DirectDiscoveryBackoffEntry {
  readonly consecutiveFailures: number;
  readonly lastAttemptAt: number;
}

const DIRECT_DISCOVERY_INITIAL_BACKOFF_MS = 60 * 60_000;
const directProviderDiscoveryBackoff = new WeakMap<
  FounderRuntimeContext["state"],
  Map<string, DirectDiscoveryBackoffEntry>
>();

function directDiscoveryBackoffMap(
  ctx: FounderRuntimeContext,
): Map<string, DirectDiscoveryBackoffEntry> {
  let map = directProviderDiscoveryBackoff.get(ctx.state);
  if (!map) {
    map = new Map();
    directProviderDiscoveryBackoff.set(ctx.state, map);
  }
  return map;
}

function directDiscoveryBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.min(4, consecutiveFailures - 1));
  return Math.min(
    PROVIDER_MODELS_REFRESH_MS,
    DIRECT_DISCOVERY_INITIAL_BACKOFF_MS * 2 ** exponent,
  );
}

const modelsDevRefreshInflight = new WeakMap<
  FounderRuntimeContext["state"],
  Promise<void>
>();
const modelsDevDiscoveryBackoff = new WeakMap<
  FounderRuntimeContext["state"],
  DirectDiscoveryBackoffEntry
>();

function providerDataPolicyFromDefinition(
  definition: FounderProviderDefinition,
): ModelFabricModule.ModelDataPolicy {
  const accepted =
    definition.policy.endpointProfile.dataHandling.acceptedClassifications;
  const maximumClassification =
    (["restricted", "confidential", "internal", "public"] as const).find(
      (classification) => accepted.includes(classification),
    ) ?? "public";
  return {
    local: definition.policy.endpointProfile.dataHandling.local,
    maximumClassification,
    residencies: [
      ...definition.policy.endpointProfile.dataHandling.residencies,
    ].sort(),
    zeroRetention: definition.policy.endpointProfile.dataHandling.zeroRetention,
  };
}

/**
 * Classifies discovered and Models.dev models for a connected provider within
 * that provider's existing policy/classification envelope, keeping unsupported
 * models visible with plain-English reasons.
 */
export async function classifyConnectedProviderModelsWithModelsDev(
  ctx: FounderRuntimeContext,
  providerId: CredentialledProviderId,
  discoveredModelIds?: readonly string[],
) {
  const definition = BUILT_IN_FOUNDER_PROVIDERS.find(
    (entry) => entry.id === providerId,
  );
  if (!definition) return undefined;
  const connected = rtHasProviderCredential(ctx, providerId);
  return rtCatalogueStore(ctx).classifyProviderModels(
    providerId,
    {
      dataPolicy: providerDataPolicyFromDefinition(definition),
      providerConnected: connected,
      providerId,
    },
    discoveredModelIds,
  );
}

async function filterAndMergeWithModelsDev(
  ctx: FounderRuntimeContext,
  providerId: string,
  discoveredIds: readonly string[],
): Promise<readonly string[]> {
  if (
    !CREDENTIALLED_PROVIDER_IDS.includes(providerId as CredentialledProviderId)
  ) {
    return discoveredIds;
  }
  const classified = await classifyConnectedProviderModelsWithModelsDev(
    ctx,
    providerId as CredentialledProviderId,
    discoveredIds,
  ).catch(() => undefined);
  if (!classified || !classified.catalogueFresh) {
    return discoveredIds;
  }

  const unsupportedIds = new Set(
    classified.classification.unsupportedModels.map(
      (entry) => entry.model.modelId,
    ),
  );
  const filteredDirect = discoveredIds.filter((id) => !unsupportedIds.has(id));
  const autoSelectableFromModelsDev = classified.classification.allModels
    .filter((entry) => entry.eligibility.autoSelectable)
    .map((entry) => entry.model.modelId);

  return [
    ...new Set([...filteredDirect, ...autoSelectableFromModelsDev]),
  ].slice(0, 2_000);
}

async function refreshSingleProviderModels(
  ctx: FounderRuntimeContext,
  providerId: string,
): Promise<void> {
  if (providerId === "openrouter") {
    const apiKey = await rtReadProviderCredential(ctx, "openrouter");
    await rtCatalogueStore(ctx).refresh(apiKey);
    await rtRefreshModelsDevCatalogueIfStale(ctx).catch(() => undefined);
    return;
  }
  if (providerId === "ollama") {
    ctx.state.ollamaDiscovery = undefined;
    await rtOllamaProvider(ctx);
    return;
  }
  if (isLocalCliProviderId(providerId)) {
    await ctx.runtime.listLocalClis(true);
    return;
  }
  if (LIVE_DISCOVERABLE_PROVIDER_IDS.has(providerId)) {
    const backoffMap = directDiscoveryBackoffMap(ctx);
    try {
      const apiKey = await rtReadProviderCredential(
        ctx,
        providerId as CredentialledProviderId,
      );
      const { fetchProviderModels } = await import("@teyrin/model-fabric");
      const result = await fetchProviderModels(providerId, apiKey, {
        ...(ctx.state.modelCatalogueFetch
          ? { fetchImplementation: ctx.state.modelCatalogueFetch }
          : {}),
        now: () => new Date(ctx.state.now()),
      });
      await rtRefreshModelsDevCatalogueIfStale(ctx).catch(() => undefined);
      const models = await filterAndMergeWithModelsDev(
        ctx,
        providerId,
        result.models.map((entry) => entry.id),
      );
      const current = {
        ...ctx.state.founderState.loadProviderDiscoveredModels(),
      };
      current[providerId] = {
        fetchedAt: result.fetchedAt,
        models,
      };
      ctx.state.founderState.saveProviderDiscoveredModels(current);
      backoffMap.delete(providerId);
    } catch (error) {
      const previous = backoffMap.get(providerId);
      backoffMap.set(providerId, {
        consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
        lastAttemptAt: ctx.state.now(),
      });
      throw error;
    }
  }
}

export async function refreshProviderModels(
  ctx: FounderRuntimeContext,
  providerId?: unknown,
): Promise<FounderProviderState> {
  if (providerId !== undefined && providerId !== null && providerId !== "") {
    if (!isFounderRouteProviderId(providerId)) {
      throw new TypeError("Provider identifier is invalid.");
    }
    rtClearProviderCooldown(ctx, providerId);
    await refreshSingleProviderModels(ctx, providerId);
    return ctx.runtime.getProviderState();
  }

  const configuredCredentialled = CREDENTIALLED_PROVIDER_IDS.filter((id) =>
    rtHasProviderCredential(ctx, id),
  );
  for (const id of configuredCredentialled) {
    rtClearProviderCooldown(ctx, id);
  }
  await Promise.allSettled([
    ...configuredCredentialled.map((id) =>
      refreshSingleProviderModels(ctx, id),
    ),
    (async () => {
      ctx.state.ollamaDiscovery = undefined;
      await rtOllamaProvider(ctx);
    })(),
  ]);
  return ctx.runtime.getProviderState();
}

export async function getProviderState(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderState> {
  const profiles = await rtKnownProviderProfiles(ctx);
  const researchProfiles = rtKnownResearchProfiles(ctx);
  const disabledProviders = ctx.state.founderState.loadDisabledProviders();
  const selected = profiles.find((profile) => profile.configured) ??
    profiles[0] ?? {
      configured: false,
      endpoint: "",
      id: "deepseek" as const,
      local: false,
      model: "deepseek-flash",
      provider: "DeepSeek",
    };
  return {
    configured: selected.configured,
    ...(disabledProviders.length > 0 ? { disabledProviders } : {}),
    endpoint: selected.endpoint,
    model: selected.model,
    profiles,
    provider: selected.provider,
    researchConfigured: researchProfiles.some((profile) => profile.configured),
    researchProfiles,
  };
}

/**
 * Temporarily pauses or re-enables a provider without removing its stored
 * credentials or CLI login. Paused providers are omitted from Chat, Auto
 * routing, and Orchestrate runs until re-enabled.
 */
export async function setProviderDisabled(
  ctx: FounderRuntimeContext,
  providerId: unknown,
  disabled: unknown,
): Promise<FounderProviderState> {
  if (
    typeof providerId !== "string" ||
    !/^[a-z0-9_-]{1,32}$/u.test(providerId.trim())
  ) {
    throw new TypeError("A valid provider identifier is required.");
  }
  if (typeof disabled !== "boolean") {
    throw new TypeError("Disabled state must be true or false.");
  }
  const normalized = providerId.trim();
  const next = new Set(ctx.state.founderState.loadDisabledProviders());
  if (disabled) {
    next.add(normalized);
  } else {
    next.delete(normalized);
    ctx.runtime.approveProvider(normalized);
    rtClearProviderCooldown(ctx, normalized);
  }
  ctx.state.founderState.saveDisabledProviders([...next]);
  return ctx.runtime.getProviderState();
}

export async function configureDeepSeek(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<FounderProviderState> {
  if (typeof apiKey !== "string" || apiKey.trim().length < 16) {
    throw new TypeError("A valid DeepSeek API key is required.");
  }
  if (apiKey.length > 2_048) {
    throw new TypeError("The DeepSeek API key is too long.");
  }
  await mkdir(ctx.state.secureDirectory, { recursive: true });
  await rtWriteProviderCredential(ctx, "deepseek", apiKey.trim());
  rtClearProviderCooldown(ctx, "deepseek");
  return ctx.runtime.getProviderState();
}

export async function configureOpenRouter(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<FounderProviderState> {
  return rtConfigureCredentialledProvider(ctx, "openrouter", apiKey);
}

/**
 * Stores a key for any first-party route that takes one.
 *
 * The identifier is checked against the built-in list rather than trusted,
 * so a renderer cannot name a provider into existence and have a credential
 * written under it.
 */
export async function configureProvider(
  ctx: FounderRuntimeContext,
  providerId: unknown,
  apiKey: unknown,
): Promise<FounderProviderState> {
  if (
    typeof providerId !== "string" ||
    !(CREDENTIALLED_PROVIDER_IDS as readonly string[]).includes(providerId)
  ) {
    throw new TypeError("That provider is not an approved route.");
  }
  return rtConfigureCredentialledProvider(
    ctx,
    providerId as CredentialledProviderId,
    apiKey,
  );
}

export async function configureResearchBrave(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<void> {
  await rtConfigureResearchProvider(ctx, "brave", apiKey);
}

export async function configureResearchPerplexity(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<void> {
  await rtConfigureResearchProvider(ctx, "perplexity", apiKey);
}

export async function configureResearchTavily(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<void> {
  await rtConfigureResearchProvider(ctx, "tavily", apiKey);
}

export async function configureResearchFirecrawl(
  ctx: FounderRuntimeContext,
  apiKey: unknown,
): Promise<void> {
  await rtConfigureResearchProvider(ctx, "firecrawl", apiKey);
}

export async function rtConfigureResearchProvider(
  ctx: FounderRuntimeContext,
  providerId: ResearchProviderKind,
  apiKey: unknown,
): Promise<void> {
  if (
    typeof apiKey !== "string" ||
    apiKey.trim().length < 16 ||
    apiKey.length > 2_048
  ) {
    throw new TypeError("A valid research API key is required.");
  }
  await writePrivateFile(
    rtResearchCredentialPath(ctx, providerId),
    ctx.state.encryption.encryptString(apiKey.trim()),
  );
}

export async function configureGenericProvider(
  ctx: FounderRuntimeContext,
  configuration: GenericProviderConfigurationV1,
  apiKey: unknown,
): Promise<FounderProviderState> {
  assertGenericProviderConfiguration(configuration);
  if (typeof apiKey !== "string" || apiKey.trim().length < 16) {
    throw new TypeError("A valid generic provider API key is required.");
  }
  createGenericProviderDefinitionFromConfiguration(configuration);
  await writePrivateFile(
    rtGenericProviderConfigurationPath(ctx),
    ctx.state.encryption.encryptString(JSON.stringify(configuration)),
  );
  await rtWriteGenericProviderCredential(
    ctx,
    configuration.configurationDigest,
    apiKey.trim(),
  );
  rtClearProviderCooldown(ctx, "generic");
  return ctx.runtime.getProviderState();
}

/**
 * Public-web tools for this run, when web research is allowed for the
 * prompt's data. "Automatic" and explicit requests are consented; "ask"
 * asks once, at the first search the model makes.
 */
export const MAX_WEB_SEARCHES_PER_ROUND = 3;

const WEB_SEARCH_QUERY_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

interface ExecutedRoundSearchEntryV1 {
  readonly domainsKey: string;
  readonly normalisedLower: string;
  readonly tokens: ReadonlySet<string>;
}

interface WebSearchRoundBucketV1 {
  readonly executed: ExecutedRoundSearchEntryV1[];
}

interface WebSearchSessionGovernorStateV1 {
  activeBurstCalls: number;
  burstSeq: number;
  readonly completedBySignature: Map<
    string,
    { readonly callId: string; readonly result: TrustedChatToolResultV1 }
  >;
  readonly roundByCallId: Map<string, number>;
  readonly rounds: Map<string, WebSearchRoundBucketV1>;
  successfulSearches: number;
}

const webSearchSessionGovernors = new WeakMap<
  WebResearchSessionV1,
  WebSearchSessionGovernorStateV1
>();

export function recordWebSearchToolRoundV1(
  session: WebResearchSessionV1 | undefined,
  toolCallId: string,
  round: number,
): void {
  if (!session || !toolCallId || !Number.isSafeInteger(round)) return;
  const governor = webSearchSessionGovernors.get(session);
  if (!governor) return;
  governor.roundByCallId.set(toolCallId, round);
}

function normaliseSearchQueryForDedup(query: string): {
  readonly normalisedLower: string;
  readonly tokens: ReadonlySet<string>;
} {
  const normalisedLower = query.replace(/\s+/gu, " ").trim().toLowerCase();
  const rawTokens = normalisedLower
    .replace(/[^a-z0-9]+/gu, " ")
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  const meaningful = rawTokens.filter(
    (token) => token.length >= 2 && !WEB_SEARCH_QUERY_STOP_WORDS.has(token),
  );
  return {
    normalisedLower,
    tokens: new Set(meaningful.length > 0 ? meaningful : rawTokens),
  };
}

function normaliseSearchDomainsKey(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "";
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
    .sort()
    .join(",");
}

function areNearDuplicateSearchQueries(
  left: ExecutedRoundSearchEntryV1,
  right: ExecutedRoundSearchEntryV1,
): boolean {
  if (left.domainsKey !== right.domainsKey) return false;
  if (left.normalisedLower === right.normalisedLower) return true;
  if (left.tokens.size < 2 || right.tokens.size < 2) return false;
  let intersection = 0;
  for (const token of left.tokens) {
    if (right.tokens.has(token)) intersection += 1;
  }
  const union = left.tokens.size + right.tokens.size - intersection;
  if (union === 0) return false;
  return intersection / union >= 0.75;
}

function safePlainEnglishSearchError(error: unknown): string {
  if (error instanceof RollingSpendCapExceededError) {
    return error.message;
  }
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  if (error instanceof WebResearchSessionError) {
    switch (error.code) {
      case "consent_denied":
        return "Web search was not approved for this request. Answer using your existing knowledge without searching the web.";
      case "time_exceeded":
        return "Web search timed out before results arrived. Answer using any sources already gathered or your general knowledge, and note that live search timed out.";
      case "phase_closed":
        return "The web search window for this turn has closed. Answer using the sources already gathered.";
      case "limit_exceeded":
        return "The per-turn web search limit was reached. Give a complete, helpful answer using the sources already gathered, and briefly note any specific detail (such as holiday opening hours) the user should check directly.";
      case "replay_denied":
        return "That exact search query was already run in this turn. Reuse the results already provided above.";
      case "source_invalid":
        return "Live web search returned results that could not be verified as safe public HTTPS sources. Answer from available context and note that live web sources were unavailable.";
      case "cancelled":
        return "Web search was cancelled.";
      default:
        return "Web search could not complete this request. Answer using available context and note that live web results were unavailable.";
    }
  }
  if (message.includes("cannot search particular sites")) {
    return "The built-in web search is busy and cannot search particular sites right now. Search again without naming sites (a backup search is used), or read a known page on that site directly. Try one of these before answering from what you already know.";
  }
  if (
    message.includes("202") ||
    message.includes("429") ||
    message.includes("rate limit") ||
    message.includes("bot challenge") ||
    message.includes("bot-challenge") ||
    message.includes("captcha")
  ) {
    return "Live web search is temporarily rate-limited right now. Answer using any results already gathered or your general knowledge, and note that live web results were temporarily unavailable.";
  }
  if (message.includes("timed out") || message.includes("timeout")) {
    return "Live web search timed out before results arrived. Answer using any results already gathered or your general knowledge, and note that live search timed out.";
  }
  if (
    message.includes("unavailable") ||
    message.includes("not configured") ||
    message.includes("network")
  ) {
    return "Live web search could not reach the search provider right now. Answer from available context and clearly note that live web results were unavailable.";
  }
  return "Live web search encountered a temporary error and returned no results for this query. Answer using any other gathered sources or your general knowledge, and note that live search was unavailable.";
}

/**
 * Wraps a `WebResearchSessionV1` with:
 * - Per-round cap of `MAX_WEB_SEARCHES_PER_ROUND` (3) distinct `web.search`
 *   calls so a model firing 10 searches in one turn never causes 9 rate-limit
 *   or limit-exceeded failures ("1 done · 9 stopped").
 * - Same-round near-duplicate and cross-round exact-duplicate deduplication
 *   returning compact non-error guidance notes.
 * - Safe non-throwing error handling that always returns a valid, bounded,
 *   plain-English `TrustedChatToolResultV1` on transient failures so the next
 *   provider turn is never poisoned.
 */
export function attachWebSearchSessionGuardV1(
  session: WebResearchSessionV1,
): WebResearchSessionV1 {
  if (webSearchSessionGovernors.has(session)) return session;
  const governor: WebSearchSessionGovernorStateV1 = {
    activeBurstCalls: 0,
    burstSeq: 0,
    completedBySignature: new Map(),
    roundByCallId: new Map(),
    rounds: new Map(),
    successfulSearches: 0,
  };
  webSearchSessionGovernors.set(session, governor);

  const rawSearch = session.search.bind(session);
  session.search = async (
    value: JsonObject,
    signal: AbortSignal | undefined,
    metadata?: ChatToolExecutionMetadataV1,
  ): Promise<TrustedChatToolResultV1> => {
    if (signal?.aborted) {
      throw new WebResearchSessionError("Research was cancelled.", "cancelled");
    }
    const rawQuery = value["query"];
    if (typeof rawQuery !== "string" || !rawQuery.trim()) {
      return {
        classification: "public",
        content:
          "Web search requires a non-empty query string. Provide a concise search query or answer directly.",
        status: "error",
      };
    }

    const callId = metadata?.toolCallId ?? "";
    const explicitRound = callId
      ? governor.roundByCallId.get(callId)
      : undefined;
    let roundKey: string;
    if (explicitRound !== undefined) {
      roundKey = `round:${explicitRound}`;
    } else {
      if (governor.activeBurstCalls === 0) {
        governor.burstSeq += 1;
      }
      roundKey = `burst:${governor.burstSeq}`;
    }

    let bucket = governor.rounds.get(roundKey);
    if (!bucket) {
      bucket = { executed: [] };
      governor.rounds.set(roundKey, bucket);
    }

    const { normalisedLower, tokens } = normaliseSearchQueryForDedup(rawQuery);
    const domainsKey = normaliseSearchDomainsKey(value["domains"]);
    const recencyPart =
      typeof value["recencyDays"] === "number"
        ? String(value["recencyDays"])
        : "";
    const exactSignature = `${normalisedLower}|${domainsKey}|${recencyPart}`;
    const entry: ExecutedRoundSearchEntryV1 = {
      domainsKey,
      normalisedLower,
      tokens,
    };

    const priorSameRound = bucket.executed.find((existing) =>
      areNearDuplicateSearchQueries(existing, entry),
    );
    if (priorSameRound) {
      return {
        classification: "public",
        content: JSON.stringify({
          note: "A nearly identical web search is already running or completed in this round. Use the results from that web.search call to answer.",
          results: [],
          status: "deduplicated",
        }),
        status: "success",
      };
    }

    const priorCompleted = governor.completedBySignature.get(exactSignature);
    if (priorCompleted && priorCompleted.callId !== callId) {
      return {
        classification: "public",
        content: JSON.stringify({
          note: "This exact web search was already completed earlier in this turn. Reuse the results already provided above.",
          results: [],
          status: "already_searched",
        }),
        status: "success",
      };
    }

    if (bucket.executed.length >= MAX_WEB_SEARCHES_PER_ROUND) {
      return {
        classification: "public",
        content: JSON.stringify({
          note: `Web search cap reached for this round (max ${MAX_WEB_SEARCHES_PER_ROUND} distinct searches per round). Answer now using the results already returned in this round. Do not run another web.search round unless a core fact is completely missing.`,
          results: [],
          status: "capped",
        }),
        status: "success",
      };
    }

    bucket.executed.push(entry);
    governor.activeBurstCalls += 1;
    try {
      const result = await rawSearch(value, signal, metadata);
      governor.successfulSearches += 1;
      const safeContent =
        typeof result.content === "string" && result.content.trim().length > 0
          ? result.content
          : "[]";
      const safeResult: TrustedChatToolResultV1 =
        safeContent === result.content
          ? result
          : { ...result, content: safeContent };
      governor.completedBySignature.set(exactSignature, {
        callId,
        result: safeResult,
      });
      return safeResult;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (
        error instanceof WebResearchSessionError &&
        (error.code === "limit_exceeded" || error.code === "replay_denied") &&
        governor.successfulSearches > 0
      ) {
        return {
          classification: "public",
          content: JSON.stringify({
            note: safePlainEnglishSearchError(error),
            results: [],
            status:
              error.code === "replay_denied" ? "already_searched" : "capped",
          }),
          status: "success",
        };
      }
      return {
        classification: "public",
        content: safePlainEnglishSearchError(error),
        status: "error",
      };
    } finally {
      governor.activeBurstCalls = Math.max(0, governor.activeBurstCalls - 1);
    }
  };

  // Reaching the page limit is a stopping point, not a fault. Reported as a
  // failure, models try page after page and the person waits for nothing.
  const rawFetch = session.fetch.bind(session);
  session.fetch = async (
    value: JsonObject,
    signal: AbortSignal | undefined,
    metadata?: ChatToolExecutionMetadataV1,
  ): Promise<TrustedChatToolResultV1> => {
    try {
      return await rawFetch(value, signal, metadata);
    } catch (error) {
      if (signal?.aborted || !(error instanceof WebResearchSessionError)) {
        throw error;
      }
      if (error.code === "result_unknown") {
        return {
          classification: "public",
          content:
            "That resultId is not from this turn: results from earlier messages expire. Open the page with url and its https address instead, or search again.",
          status: "error",
        };
      }
      if (error.code !== "limit_exceeded" && error.code !== "replay_denied") {
        throw error;
      }
      return {
        classification: "public",
        content: JSON.stringify({
          note:
            error.code === "replay_denied"
              ? "This page was already opened in this turn. Use the copy above."
              : "No more pages can be opened in this turn. Do not open another. Answer now using the search results and pages above, and briefly note any detail the person should check directly.",
          status: error.code === "replay_denied" ? "already_opened" : "capped",
        }),
        status: "success",
      };
    }
  };

  return session;
}

export function rtWebResearchSession(
  ctx: FounderRuntimeContext,
  chat: FounderChatInput,
  classification: DataClassification,
  requestId: string,
  taskId: string,
  confirmQuery:
    | ((
        confirmation: WebResearchQueryConfirmationV1,
        signal: AbortSignal,
      ) => Promise<boolean>)
    | undefined,
  allowAutomaticWebSearch = false,
  allowConfidentialPublicQueries = false,
  allowParallelQueryFanOut = true,
  sessionContext?: {
    readonly isCodingSession?: boolean;
  },
): WebResearchSessionV1 | undefined {
  // A confidential coding chat or attached-image everyday chat may reach the
  // public web ONLY with outbound text that is itself public (the session
  // checks every query). Restricted data never qualifies.
  const confidentialPublicOk =
    allowConfidentialPublicQueries &&
    (classification === "public" ||
      classification === "internal" ||
      classification === "confidential");
  if (
    classification !== "public" &&
    classification !== "internal" &&
    !confidentialPublicOk
  ) {
    return undefined;
  }
  const prepared =
    confidentialPublicOk && classification === "confidential"
      ? rtPrepareConfidentialCodingEvidence(ctx, chat)
      : ctx.runtime.prepareChatEvidence(chat);
  const plan =
    allowAutomaticWebSearch && prepared.decision.publicWeb === "ask"
      ? approvePreparedEvidencePlan(prepared).decision
      : prepared.decision;
  const profileId = plan.researchProfileId as ResearchProviderKind | undefined;
  if (
    plan.publicWeb === "none" ||
    !profileId ||
    (plan.queryClassification !== "public" &&
      plan.queryClassification !== "internal")
  ) {
    return undefined;
  }
  // Keep everyday chats (including everyday chats with attached screenshots
  // or permitted confidential context) bounded to 4 searches and fast single-
  // query execution; reserve the 8-search ceiling for explicit research and
  // coding sessions.
  const isCodingConfidentialSession =
    sessionContext?.isCodingSession !== undefined
      ? sessionContext.isCodingSession
      : confidentialPublicOk && classification === "confidential";
  const isGeneralEverydayChat =
    chat.intent !== "research" && !isCodingConfidentialSession;
  let reservedMilliUsd = 0;
  const session = new WebResearchSessionV1({
    allowConfidentialPublicQueries: confidentialPublicOk,
    confirmQuery,
    fetchPublicSource: ctx.state.fetchPublicResearchSource,
    initialClassification: plan.queryClassification,
    initialConsentGranted: plan.publicWeb === "search",
    initialOptions: { domains: [], maxResults: plan.limits.maxResults },
    limits: {
      maxBytes: plan.limits.maxBytes,
      maxContentCharacters: 24_000,
      maxCostMilliUsd: plan.limits.maxCostMilliUsd,
      ...(isGeneralEverydayChat ? { maxFetches: 3, maxSearches: 4 } : {}),
      // The model may reach for the web several rounds in.
      maxWallClockMs: WEB_SESSION_MAX_MS,
    },
    reserveCost: (amountMilliUsd) => {
      if (reservedMilliUsd + amountMilliUsd > plan.limits.maxCostMilliUsd) {
        return false;
      }
      reservedMilliUsd += amountMilliUsd;
      return true;
    },
    search: async (query, webOptions, signal, remainingMs) => {
      const governor = webSearchSessionGovernors.get(session);
      const concurrentInBurst = (governor?.activeBurstCalls ?? 1) > 1;
      return (
        await rtSearchResearch(
          ctx,
          query,
          taskId,
          profileId,
          plan,
          signal,
          webOptions,
          remainingMs,
          chat.researchProviderId !== "openrouter",
          {
            allowMultiQueryFanOut:
              allowParallelQueryFanOut && !concurrentInBurst,
            ...(isGeneralEverydayChat ? { fastGeneralChat: true } : {}),
            ...(chat.intent ? { intent: chat.intent } : {}),
          },
        )
      ).map((item) => ({ ...item, provider: profileId }));
    },
    sessionId: `web_${requestId}`,
    userPrompt: chat.prompt,
  });
  return attachWebSearchSessionGuardV1(session);
}

/**
 * Cloud providers the owner explicitly approved for confidential chat data
 * (such as files, email, code and longer pasted text). Restricted secrets
 * remain blocked from cloud providers regardless of this setting.
 */
/**
 * Main-process only. Reads the stored API key for the two cloud providers the
 * desktop voice feature may use. Never returns a key to the renderer.
 */
export async function readVoiceProviderCredential(
  ctx: FounderRuntimeContext,
  providerId: "google" | "openai" | "openrouter",
): Promise<string | null> {
  if (!rtHasProviderCredential(ctx, providerId)) return null;
  try {
    return await rtReadProviderCredential(ctx, providerId);
  } catch {
    return null;
  }
}

/** Whether the owner approved this cloud provider for confidential data. */
export function isConfidentialCloudAllowedFor(
  ctx: FounderRuntimeContext,
  providerId: "google" | "openai",
): boolean {
  return ctx.runtime
    .getConfidentialCloudProviders()
    .some((provider) => provider === providerId);
}

/**
 * Providers trusted with confidential chat data: every cloud provider and
 * subscription CLI, except those the owner turned off in Settings (M10).
 */
export function getConfidentialCloudProviders(
  ctx: FounderRuntimeContext,
): readonly ConfidentialOptInProviderId[] {
  const blocked = new Set(
    ctx.state.founderState.loadConfidentialCloudBlockedProviders(),
  );
  return [...CLOUD_FOUNDER_PROVIDER_IDS, ...LOCAL_CLI_PROVIDER_IDS].filter(
    (provider): provider is ConfidentialOptInProviderId =>
      isConfidentialOptInProviderId(provider) && !blocked.has(provider),
  );
}

export async function getConfidentialCloudAccessState(
  ctx: FounderRuntimeContext,
): Promise<FounderConfidentialCloudAccessState> {
  const allowedProviders = ctx.runtime.getConfidentialCloudProviders();
  const allowedSet = new Set(allowedProviders);
  const generic = await rtConfiguredGenericProvider(ctx);
  const detectedClis = await ctx.runtime.listLocalClis(false).catch(() => []);
  const installedClis = new Set(
    detectedClis.filter((cli) => cli.installed).map((cli) => cli.id),
  );
  const providerLabels = new Map<CloudFounderProviderId, string>(
    BUILT_IN_FOUNDER_PROVIDERS.map((definition) => [
      definition.id as CloudFounderProviderId,
      definition.displayName,
    ]),
  );
  providerLabels.set("teyrin", "Teyrin plan");
  providerLabels.set(
    "generic",
    generic?.displayName ?? "Generic OpenAI-compatible",
  );
  const cloudProviders = CLOUD_FOUNDER_PROVIDER_IDS.map((id) => ({
    allowed: allowedSet.has(id),
    configured:
      id === "generic"
        ? generic !== undefined && rtHasProviderCredential(ctx, "generic")
        : rtHasProviderCredential(ctx, id),
    id: id as ConfidentialOptInProviderId,
    provider: providerLabels.get(id) ?? id,
  }));
  const cliProviders = LOCAL_CLI_PROVIDER_IDS.map((id) => ({
    allowed: allowedSet.has(id),
    configured: installedClis.has(id),
    id: id as ConfidentialOptInProviderId,
    provider: localCliDisplayNameFor(id),
  }));
  return {
    allowedProviders,
    providers: [...cloudProviders, ...cliProviders],
  };
}

export async function setConfidentialCloudAccess(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderConfidentialCloudAccessState> {
  if (!isRecord(input)) {
    throw new TypeError("Confidential cloud access update is invalid.");
  }
  for (const key of Object.keys(input)) {
    if (key !== "allowed" && key !== "providerId") {
      throw new TypeError(
        "Confidential cloud access update contains an unsupported field.",
      );
    }
  }
  const providerId = input["providerId"];
  const allowed = input["allowed"];
  if (
    !isConfidentialOptInProviderId(providerId) ||
    typeof allowed !== "boolean"
  ) {
    throw new TypeError("Confidential cloud access update is invalid.");
  }
  const blocked = new Set(
    ctx.state.founderState.loadConfidentialCloudBlockedProviders(),
  );
  if (allowed) blocked.delete(providerId);
  else blocked.add(providerId);
  ctx.state.founderState.saveConfidentialCloudBlockedProviders([...blocked]);
  return ctx.runtime.getConfidentialCloudAccessState();
}

export async function rtLoadProvidersForRun(
  ctx: FounderRuntimeContext,
  scheduledReadOnly: boolean,
): Promise<{
  /** Set when every model set up is a plan kept out of this run: why. */
  readonly onlyBlockedPlans: string | undefined;
  /** Why this provider may not be used in this run, when it may not. */
  readonly planBlocked: (providerId: unknown) => string | undefined;
  readonly configured: readonly RuntimeProviderDefinition[];
}> {
  const allConfigured = await rtConfiguredProviders(ctx);
  const plansAllowed =
    ctx.state.founderState.loadAllowSubscriptionCliUnattended();
  const planBlocked = (providerId: unknown) =>
    scheduledReadOnly && !mayRunWhileAway(providerId, plansAllowed)
      ? planBlockedWhileAwayMessage(providerId)
      : undefined;
  const configured = allConfigured.filter(({ id }) => !planBlocked(id));
  // Offer to allow a plan only when there is one that allowing would help.
  const first =
    allConfigured.find(
      ({ id }) => planBlocked(id) && !plansAllowed && id !== "claude-cli",
    ) ?? allConfigured[0];
  return {
    configured,
    onlyBlockedPlans:
      first && configured.length === 0 ? planBlocked(first.id) : undefined,
    planBlocked,
  };
}

/**
 * What stops every automation, if anything does: a plan the owner could allow,
 * or having nothing but a Claude plan, which automations never use.
 */
export async function automationsBlockedBy(
  ctx: FounderRuntimeContext,
): Promise<AutomationsBlockedByV1 | undefined> {
  const { onlyBlockedPlans } = await rtLoadProvidersForRun(ctx, true);
  if (!onlyBlockedPlans) return undefined;
  return onlyBlockedPlans === CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR
    ? "claude_only"
    : "plan_not_allowed";
}

export async function rtConfigureCredentialledProvider(
  ctx: FounderRuntimeContext,
  providerId: CredentialledProviderId,
  apiKey: unknown,
): Promise<FounderProviderState> {
  if (typeof apiKey !== "string" || apiKey.trim().length < 16) {
    throw new TypeError("A valid provider API key is required.");
  }
  if (apiKey.length > 2_048) {
    throw new TypeError("The provider API key is too long.");
  }
  await rtWriteProviderCredential(ctx, providerId, apiKey.trim());
  directDiscoveryBackoffMap(ctx).delete(providerId);
  rtClearProviderCooldown(ctx, providerId);
  // Connecting a provider should expose its current catalogue without asking
  // the owner to hunt for a separate refresh. Discovery is bounded and
  // best-effort: a provider outage must not discard a valid saved key.
  try {
    await refreshSingleProviderModels(ctx, providerId);
  } catch {
    // The credential is saved; the periodic refresh will retry.
  }
  return ctx.runtime.getProviderState();
}

export function rtProviderCredentialPath(
  ctx: FounderRuntimeContext,
  providerId: Exclude<FounderProviderId, "ollama">,
): string {
  return join(ctx.state.secureDirectory, `${providerId}-api-key.enc`);
}

export function rtGenericProviderConfigurationPath(
  ctx: FounderRuntimeContext,
): string {
  return join(ctx.state.secureDirectory, "generic-provider-profile.enc");
}

export function rtResearchCredentialPath(
  ctx: FounderRuntimeContext,
  providerId: ResearchProviderKind,
): string {
  // Preserve the already-configured Perplexity founder-alpha credential
  // location; other reviewed research providers receive separate envelopes.
  return join(
    ctx.state.secureDirectory,
    providerId === "perplexity"
      ? "perplexity-research-api-key.enc"
      : `${providerId}-research-api-key.enc`,
  );
}

export function rtHasResearchCredential(
  ctx: FounderRuntimeContext,
  providerId: ResearchProviderKind,
): boolean {
  return existsSync(rtResearchCredentialPath(ctx, providerId));
}

export function rtHasProviderCredential(
  ctx: FounderRuntimeContext,
  providerId: Exclude<FounderProviderId, "ollama">,
): boolean {
  if (providerId === "teyrin") {
    return ctx.state.planModels?.current() !== undefined;
  }
  // Presence is enough for routing. Decryption occurs only after the
  // effective classification has selected an eligible immutable profile.
  return existsSync(rtProviderCredentialPath(ctx, providerId));
}

export async function rtWriteProviderCredential(
  ctx: FounderRuntimeContext,
  providerId: Exclude<FounderProviderId, "ollama">,
  apiKey: string,
): Promise<void> {
  await writePrivateFile(
    rtProviderCredentialPath(ctx, providerId),
    ctx.state.encryption.encryptString(apiKey),
  );
}

export interface CloudSyncProviderKeyRecordV1 {
  readonly apiKey?: string;
  readonly deleted?: boolean;
  readonly deletedAt?: string;
  readonly providerId: CredentialledProviderId;
  readonly updatedAt: string;
}

/**
 * Main-process-only export of approved AI model provider API keys for opt-in
 * zero-knowledge Cloud Sync (`provider_key_vault`). Never exposed to IPC or
 * renderer; local CLI logins, OAuth sessions, MCP secrets and generic keys are
 * never included.
 */
export async function exportCloudSyncProviderKeys(
  ctx: FounderRuntimeContext,
): Promise<readonly CloudSyncProviderKeyRecordV1[]> {
  const out: CloudSyncProviderKeyRecordV1[] = [];
  for (const providerId of CREDENTIALLED_PROVIDER_IDS) {
    if (!rtHasProviderCredential(ctx, providerId)) continue;
    const path = rtProviderCredentialPath(ctx, providerId);
    try {
      const apiKey = (await rtReadProviderCredential(ctx, providerId)).trim();
      if (apiKey.length < 16 || apiKey.length > 2_048) continue;
      let updatedAt: string;
      try {
        updatedAt = statSync(path).mtime.toISOString();
      } catch {
        updatedAt = new Date().toISOString();
      }
      out.push({ apiKey, providerId, updatedAt });
    } catch {
      // Skip unreadable credentials without blocking other providers.
    }
  }
  return out;
}

/**
 * Main-process-only application of a decrypted `provider_key_vault` record
 * directly into OS `safeStorage`. Respects newer local key rotations and
 * deletes removed keys cleanly without ever passing secrets to the renderer.
 */
export async function applyCloudSyncProviderKey(
  ctx: FounderRuntimeContext,
  record: CloudSyncProviderKeyRecordV1,
  options?: { readonly locallyModified?: boolean },
): Promise<{ readonly changed: boolean; readonly keptLocal?: boolean }> {
  if (
    !(CREDENTIALLED_PROVIDER_IDS as readonly string[]).includes(
      record.providerId,
    )
  ) {
    return { changed: false };
  }
  const path = rtProviderCredentialPath(ctx, record.providerId);
  const remoteMs = Date.parse(record.updatedAt);
  let localMs = 0;
  const hasLocal = rtHasProviderCredential(ctx, record.providerId);
  if (hasLocal) {
    try {
      localMs = statSync(path).mtimeMs;
    } catch {
      localMs = 0;
    }
  }
  const localBeatsRemote =
    options?.locallyModified === true &&
    Number.isFinite(remoteMs) &&
    localMs > remoteMs + 1_000;

  if (record.deleted === true) {
    if (!hasLocal) return { changed: false };
    if (localBeatsRemote) {
      return { changed: false, keptLocal: true };
    }
    await rm(path, { force: true });
    directDiscoveryBackoffMap(ctx).delete(record.providerId);
    rtClearProviderCooldown(ctx, record.providerId);
    return { changed: true };
  }

  const nextKey = record.apiKey?.trim() ?? "";
  if (nextKey.length < 16 || nextKey.length > 2_048) {
    return { changed: false };
  }
  if (hasLocal) {
    try {
      const existing = (
        await rtReadProviderCredential(ctx, record.providerId)
      ).trim();
      if (existing === nextKey) {
        return { changed: false };
      }
    } catch {
      // Overwrite corrupted local file if remote is newer.
    }
    if (localBeatsRemote) {
      return { changed: false, keptLocal: true };
    }
  }

  await mkdir(ctx.state.secureDirectory, { recursive: true });
  await rtWriteProviderCredential(ctx, record.providerId, nextKey);
  if (Number.isFinite(remoteMs) && remoteMs > 0) {
    const stamp = new Date(remoteMs);
    await utimes(path, stamp, stamp).catch(() => undefined);
  }
  directDiscoveryBackoffMap(ctx).delete(record.providerId);
  rtClearProviderCooldown(ctx, record.providerId);
  return { changed: true };
}

export async function rtWriteGenericProviderCredential(
  ctx: FounderRuntimeContext,
  configurationDigest: string,
  apiKey: string,
): Promise<void> {
  await writePrivateFile(
    rtProviderCredentialPath(ctx, "generic"),
    ctx.state.encryption.encryptString(
      JSON.stringify({
        apiKey,
        configurationDigest,
        version: "generic-provider-key-binding-v1",
      }),
    ),
  );
}

/**
 * The OpenRouter catalogue and the user's model selection.
 *
 * The credential is read and used inside this runtime. It is never handed to
 * the catalogue store's caller, to IPC or to the renderer, which receive only
 * the projected view.
 */
export async function modelCatalogue(
  ctx: FounderRuntimeContext,
): Promise<CatalogueViewV1> {
  return rtCatalogueStore(ctx).view();
}

export async function refreshModelCatalogue(
  ctx: FounderRuntimeContext,
): Promise<CatalogueViewV1> {
  void rtRefreshExternalPriorsIfStale(ctx).catch(() => undefined);
  try {
    return await rtCatalogueStore(ctx).refresh(
      await rtReadProviderCredential(ctx, "openrouter"),
    );
  } catch (error) {
    recordChatFailure("catalogue_refresh", error, {
      dispatched: true,
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      stage: "catalogue_refresh",
    });
    throw error;
  }
}

const OPENROUTER_KEY_STATUS_ORIGIN = "https://openrouter.ai";
const OPENROUTER_KEY_STATUS_PATH = "/api/v1/key";
const MAX_KEY_STATUS_BYTES = 64 * 1024;
const DEFAULT_KEY_STATUS_TIMEOUT_MS = 10_000;

export type OpenRouterKeyStatusStateV1 =
  | "auth_rejected"
  | "forbidden"
  | "limit_exhausted"
  | "not_configured"
  | "offline"
  | "ok"
  | "rate_limited"
  | "unavailable";

export interface OpenRouterKeyStatusV1 {
  readonly checkedAt: string;
  readonly configured: boolean;
  readonly diagnostic?: ProviderFailureDiagnosticV1;
  readonly isFreeTier?: boolean;
  readonly isProvisioningKey?: boolean;
  readonly limitRemainingUsd?: number;
  readonly limitReset?: "daily" | "monthly" | "weekly" | null;
  readonly limitUsd?: number | null;
  readonly ok: boolean;
  readonly providerId: "openrouter";
  readonly status: OpenRouterKeyStatusStateV1;
  readonly usageDailyUsd?: number;
  readonly usageMonthlyUsd?: number;
  readonly usageUsd?: number;
  readonly usageWeeklyUsd?: number;
}

export interface OpenRouterKeyStatusOptionsV1 {
  readonly fetchImplementation?: ModelFabricModule.FetchCatalogueOptions["fetchImplementation"];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function safeNonNegativeUsd(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function safeLimitReset(
  value: unknown,
): "daily" | "monthly" | "weekly" | null | undefined {
  if (value === null) return null;
  if (value === "daily" || value === "weekly" || value === "monthly") {
    return value;
  }
  return undefined;
}

async function readBoundedKeyStatusJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const declared = Number(response.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("OpenRouter key status response exceeded size limit.");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new Error("OpenRouter key status response exceeded size limit.");
    }
    return JSON.parse(body) as unknown;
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
        throw new Error("OpenRouter key status response exceeded size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    Buffer.concat(chunks, totalBytes).toString("utf8"),
  ) as unknown;
}

/**
 * Checks OpenRouter key status and allowance using the main-process broker-held
 * credential (`GET https://openrouter.ai/api/v1/key`). Projects only a closed
 * allowlist of non-secret numeric/boolean status fields; labels, key hashes,
 * raw response bodies, headers, and credentials are never returned or logged.
 */
export async function checkOpenRouterKeyStatus(
  ctx: FounderRuntimeContext,
  options: OpenRouterKeyStatusOptionsV1 = {},
): Promise<OpenRouterKeyStatusV1> {
  const checkedAt = new Date(ctx.state.now()).toISOString();
  if (!rtHasProviderCredential(ctx, "openrouter")) {
    return {
      checkedAt,
      configured: false,
      ok: false,
      providerId: "openrouter",
      status: "not_configured",
    };
  }
  let apiKey: string;
  try {
    apiKey = await rtReadProviderCredential(ctx, "openrouter");
  } catch (error) {
    const diagnostic = recordChatFailure("key_status_check", error, {
      dispatched: false,
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      stage: "key_status_check",
    });
    return {
      checkedAt,
      configured: true,
      diagnostic,
      ok: false,
      providerId: "openrouter",
      status: "unavailable",
    };
  }

  const url = new URL(OPENROUTER_KEY_STATUS_PATH, OPENROUTER_KEY_STATUS_ORIGIN);
  if (url.origin !== OPENROUTER_KEY_STATUS_ORIGIN) {
    return {
      checkedAt,
      configured: true,
      ok: false,
      providerId: "openrouter",
      status: "unavailable",
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.min(30_000, Math.max(250, Math.round(options.timeoutMs)))
      : DEFAULT_KEY_STATUS_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Request timed out.")),
    timeoutMs,
  );
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      const diagnostic = classifyProviderFailure(
        new Error("Request timed out."),
        {
          dispatched: false,
          providerId: "openrouter",
          providerLabel: "OpenRouter",
          stage: "key_status_check",
        },
      );
      return {
        checkedAt,
        configured: true,
        diagnostic,
        ok: false,
        providerId: "openrouter",
        status: "unavailable",
      };
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const fetchImpl =
    options.fetchImplementation ?? ctx.state.modelCatalogueFetch ?? fetch;
  try {
    const response = await fetchImpl(url.toString(), {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      const status = response.status;
      const retryAfterRaw = response.headers?.get("retry-after");
      const retryAfterMs =
        typeof retryAfterRaw === "string" &&
        /^\d+(?:\.\d+)?$/u.test(retryAfterRaw.trim())
          ? Math.min(
              60_000,
              Math.max(1_000, Math.round(Number(retryAfterRaw.trim()) * 1_000)),
            )
          : undefined;
      const httpError = Object.assign(
        new Error(`Provider request failed with status ${status}.`),
        {
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          status,
        },
      );
      const diagnostic = recordChatFailure("key_status_check", httpError, {
        dispatched: true,
        providerId: "openrouter",
        providerLabel: "OpenRouter",
        stage: "key_status_check",
      });
      const mappedStatus: OpenRouterKeyStatusStateV1 =
        status === 401
          ? "auth_rejected"
          : status === 402
            ? "limit_exhausted"
            : status === 403
              ? "forbidden"
              : status === 429
                ? "rate_limited"
                : "unavailable";
      return {
        checkedAt,
        configured: true,
        diagnostic,
        ok: false,
        providerId: "openrouter",
        status: mappedStatus,
      };
    }

    const payload = await readBoundedKeyStatusJson(
      response,
      MAX_KEY_STATUS_BYTES,
    );
    const data =
      isRecord(payload) && isRecord(payload["data"])
        ? payload["data"]
        : undefined;
    if (!data) {
      const diagnostic = classifyProviderFailure(
        new Error("Invalid OpenRouter key status payload."),
        {
          dispatched: true,
          providerId: "openrouter",
          providerLabel: "OpenRouter",
          stage: "key_status_check",
        },
      );
      return {
        checkedAt,
        configured: true,
        diagnostic,
        ok: false,
        providerId: "openrouter",
        status: "unavailable",
      };
    }

    const usageUsd = safeNonNegativeUsd(data["usage"]);
    const usageDailyUsd = safeNonNegativeUsd(data["usage_daily"]);
    const usageWeeklyUsd = safeNonNegativeUsd(data["usage_weekly"]);
    const usageMonthlyUsd = safeNonNegativeUsd(data["usage_monthly"]);
    const limitUsd =
      data["limit"] === null ? null : safeNonNegativeUsd(data["limit"]);
    const limitRemainingUsd = safeNonNegativeUsd(data["limit_remaining"]);
    const limitReset = safeLimitReset(data["limit_reset"]);
    const isFreeTier =
      typeof data["is_free_tier"] === "boolean"
        ? data["is_free_tier"]
        : undefined;
    const isProvisioningKey =
      typeof data["is_provisioning_key"] === "boolean"
        ? data["is_provisioning_key"]
        : undefined;

    const exhausted =
      limitRemainingUsd !== undefined &&
      limitUsd !== null &&
      limitUsd !== undefined &&
      limitRemainingUsd <= 0;

    if (exhausted) {
      const diagnostic = classifyProviderFailure(
        {
          message: "Provider request failed with status 402.",
          status: 402,
        },
        {
          dispatched: true,
          providerId: "openrouter",
          providerLabel: "OpenRouter",
          stage: "key_status_check",
        },
      );
      return {
        checkedAt,
        configured: true,
        diagnostic,
        ...(isFreeTier !== undefined ? { isFreeTier } : {}),
        ...(isProvisioningKey !== undefined ? { isProvisioningKey } : {}),
        limitRemainingUsd,
        ...(limitReset !== undefined ? { limitReset } : {}),
        limitUsd,
        ok: false,
        providerId: "openrouter",
        status: "limit_exhausted",
        ...(usageDailyUsd !== undefined ? { usageDailyUsd } : {}),
        ...(usageMonthlyUsd !== undefined ? { usageMonthlyUsd } : {}),
        ...(usageUsd !== undefined ? { usageUsd } : {}),
        ...(usageWeeklyUsd !== undefined ? { usageWeeklyUsd } : {}),
      };
    }

    return {
      checkedAt,
      configured: true,
      ...(isFreeTier !== undefined ? { isFreeTier } : {}),
      ...(isProvisioningKey !== undefined ? { isProvisioningKey } : {}),
      ...(limitRemainingUsd !== undefined ? { limitRemainingUsd } : {}),
      ...(limitReset !== undefined ? { limitReset } : {}),
      ...(limitUsd !== undefined ? { limitUsd } : {}),
      ok: true,
      providerId: "openrouter",
      status: "ok",
      ...(usageDailyUsd !== undefined ? { usageDailyUsd } : {}),
      ...(usageMonthlyUsd !== undefined ? { usageMonthlyUsd } : {}),
      ...(usageUsd !== undefined ? { usageUsd } : {}),
      ...(usageWeeklyUsd !== undefined ? { usageWeeklyUsd } : {}),
    };
  } catch (error) {
    const diagnostic = recordChatFailure("key_status_check", error, {
      providerId: "openrouter",
      providerLabel: "OpenRouter",
      stage: "key_status_check",
    });
    return {
      checkedAt,
      configured: true,
      diagnostic,
      ok: false,
      providerId: "openrouter",
      status: diagnostic.category === "offline" ? "offline" : "unavailable",
    };
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function searchModelCatalogue(
  ctx: FounderRuntimeContext,
  filters: unknown,
): Promise<readonly CatalogueModelViewV1[]> {
  return rtCatalogueStore(ctx).search(catalogueFilters(filters));
}

export async function searchModelCataloguePage(
  ctx: FounderRuntimeContext,
  filters: unknown,
): Promise<CatalogueSearchPageV1> {
  return rtCatalogueStore(ctx).searchPaginated(cataloguePageFilters(filters));
}

export async function selectModels(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<CatalogueViewV1> {
  if (!isRecord(input)) {
    throw new TypeError("A model selection request is required.");
  }
  return rtCatalogueStore(ctx).setSelection(
    input["modelIds"],
    input["defaultModelId"],
  );
}

export async function setOpenRouterExclusions(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<CatalogueViewV1> {
  if (!isRecord(input)) {
    throw new TypeError("A model exclusion request is required.");
  }
  return rtCatalogueStore(ctx).setExcludedModels(
    input["excludedModelIds"],
    input["defaultModelId"],
  );
}

export async function setProviderExclusions(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<FounderProviderState> {
  if (!isRecord(input)) {
    throw new TypeError("A provider exclusion request is required.");
  }
  const providerId = input["providerId"];
  if (
    typeof providerId !== "string" ||
    providerId.trim() === "" ||
    !isFounderRouteProviderId(providerId) ||
    isLocalCliProviderId(providerId) ||
    providerId === "openrouter"
  ) {
    throw new TypeError(
      `Direct provider exclusion is not supported for '${String(providerId)}'.`,
    );
  }
  const excludedIds = input["excludedModelIds"];
  if (
    !Array.isArray(excludedIds) ||
    excludedIds.some((value) => typeof value !== "string")
  ) {
    throw new TypeError("Excluded model ids must be a list of model ids.");
  }
  const current = { ...ctx.state.founderState.loadProviderExcludedModels() };
  const cleaned = [
    ...new Set(
      excludedIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 256),
    ),
  ];
  // Refuse excluding every available model on a provider instead of silently
  // keeping one active behind the owner's back.
  if (cleaned.length > 0) {
    const knownProfiles = await rtKnownProviderProfiles(ctx);
    const matching = knownProfiles.find((entry) => entry.id === providerId);
    const discovered =
      ctx.state.founderState.loadProviderDiscoveredModels()[providerId]
        ?.models ?? [];
    const totalPool = new Set<string>([
      ...(matching?.models ?? []),
      ...discovered,
      ...(current[providerId] ?? []),
    ]);
    const remaining = [...totalPool].filter((id) => !cleaned.includes(id));
    if (totalPool.size > 0 && remaining.length === 0) {
      throw new TypeError(
        "At least one model must remain enabled for this provider.",
      );
    }
  }
  if (cleaned.length === 0) {
    delete current[providerId];
  } else {
    current[providerId] = cleaned;
  }
  ctx.state.founderState.saveProviderExcludedModels(current);
  return ctx.runtime.getProviderState();
}

/**
 * The models dispatch may call for OpenRouter. Falls back to the compiled
 * route while no catalogue selection exists, so the provider keeps working
 * before the user has chosen.
 */
/** The included models, while this computer has a current Teyrin plan. */
function rtPlanProvider(
  ctx: FounderRuntimeContext,
): FounderProviderDefinition | undefined {
  const plan = ctx.state.planModels?.current();
  return plan ? createPlanProviderDefinition(plan) : undefined;
}

export async function openRouterProvider(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderDefinition | undefined> {
  const permitted = await rtCatalogueStore(ctx).permittedModelIds();
  return permitted.length > 0
    ? createOpenRouterProviderDefinition(permitted)
    : undefined;
}

export function rtCatalogueStore(
  ctx: FounderRuntimeContext,
): ModelCatalogueStore {
  ctx.state.modelCatalogue ??= new ModelCatalogueStore({
    directory: ctx.state.secureDirectory,
    encryption: {
      available: () => ctx.state.encryption.isEncryptionAvailable(),
      decrypt: (value: Buffer) => ctx.state.encryption.decryptString(value),
      encrypt: (value: string) => ctx.state.encryption.encryptString(value),
    },
    ...(ctx.state.modelCatalogueFetch
      ? { fetchImplementation: ctx.state.modelCatalogueFetch }
      : {}),
    now: () => new Date(ctx.state.now()),
  });
  return ctx.state.modelCatalogue;
}

const ARTIFICIAL_ANALYSIS_KEY_FILENAME = "artificial-analysis-api-key.enc";

export function rtArtificialAnalysisCredentialPath(
  ctx: FounderRuntimeContext,
): string {
  return join(ctx.state.secureDirectory, ARTIFICIAL_ANALYSIS_KEY_FILENAME);
}

export function rtHasArtificialAnalysisCredential(
  ctx: FounderRuntimeContext,
): boolean {
  return existsSync(rtArtificialAnalysisCredentialPath(ctx));
}

export async function rtReadArtificialAnalysisCredential(
  ctx: FounderRuntimeContext,
): Promise<string> {
  const apiKey = ctx.state.encryption.decryptString(
    await readFile(rtArtificialAnalysisCredentialPath(ctx)),
  );
  if (!apiKey.trim()) {
    throw new Error("Empty Artificial Analysis credential.");
  }
  return apiKey.trim();
}

export async function rtWriteArtificialAnalysisCredential(
  ctx: FounderRuntimeContext,
  apiKey: string,
): Promise<void> {
  const clean = apiKey.trim();
  if (!clean || /\s/u.test(clean)) {
    throw new TypeError(
      "Artificial Analysis API key cannot contain whitespace.",
    );
  }
  await writePrivateFile(
    rtArtificialAnalysisCredentialPath(ctx),
    ctx.state.encryption.encryptString(clean),
  );
}

export async function rtDeleteArtificialAnalysisCredential(
  ctx: FounderRuntimeContext,
): Promise<void> {
  await rm(rtArtificialAnalysisCredentialPath(ctx), { force: true });
}

export function rtExternalPriorsStore(
  ctx: FounderRuntimeContext,
): ExternalRoutingPriorsStoreV1 {
  ctx.state.externalRoutingPriors ??= new ExternalRoutingPriorsStoreV1(
    ctx.state.founderState,
    { nowMs: ctx.state.now },
  );
  return ctx.state.externalRoutingPriors;
}

export async function rtRefreshExternalPriorsIfStale(
  ctx: FounderRuntimeContext,
  options?: { readonly force?: boolean },
): Promise<void> {
  if (ctx.state.closed) return;
  if (!ctx.state.founderState.loadExternalRoutingPriorsEnabled()) return;
  const store = rtExternalPriorsStore(ctx);
  if (options?.force !== true && store.isFresh()) return;

  const hasOpenRouter = rtHasProviderCredential(ctx, "openrouter");
  const hasAa = rtHasArtificialAnalysisCredential(ctx);
  if (!hasOpenRouter && !hasAa) return;

  const [openRouterApiKey, artificialAnalysisApiKey] = await Promise.all([
    hasOpenRouter
      ? rtReadProviderCredential(ctx, "openrouter").catch(() => undefined)
      : Promise.resolve(undefined),
    hasAa
      ? rtReadArtificialAnalysisCredential(ctx).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  if (ctx.state.closed || (!openRouterApiKey && !artificialAnalysisApiKey)) {
    return;
  }
  await store.refresh({
    ...(artificialAnalysisApiKey ? { artificialAnalysisApiKey } : {}),
    ...(options?.force === true ? { force: true } : {}),
    ...(openRouterApiKey ? { openRouterApiKey } : {}),
  });
}

export function getExternalRoutingPriorsStatus(
  ctx: FounderRuntimeContext,
): ExternalRoutingPriorsStatusViewV1 {
  return rtExternalPriorsStore(ctx).statusView({
    enabled: ctx.state.founderState.loadExternalRoutingPriorsEnabled(),
    hasArtificialAnalysisKey: rtHasArtificialAnalysisCredential(ctx),
    hasOpenRouterKey: rtHasProviderCredential(ctx, "openrouter"),
  });
}

export async function setExternalRoutingPriorsEnabled(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<ExternalRoutingPriorsStatusViewV1> {
  const enabled = isRecord(input) ? Boolean(input["enabled"]) : Boolean(input);
  ctx.state.founderState.saveExternalRoutingPriorsEnabled(enabled);
  if (enabled) {
    await rtRefreshExternalPriorsIfStale(ctx).catch(() => undefined);
  }
  return getExternalRoutingPriorsStatus(ctx);
}

export async function refreshExternalRoutingPriors(
  ctx: FounderRuntimeContext,
): Promise<ExternalRoutingPriorsStatusViewV1> {
  const hasOpenRouter = rtHasProviderCredential(ctx, "openrouter");
  const hasAa = rtHasArtificialAnalysisCredential(ctx);
  const [openRouterApiKey, artificialAnalysisApiKey] = await Promise.all([
    hasOpenRouter
      ? rtReadProviderCredential(ctx, "openrouter").catch(() => undefined)
      : Promise.resolve(undefined),
    hasAa
      ? rtReadArtificialAnalysisCredential(ctx).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  await rtExternalPriorsStore(ctx).refresh({
    ...(artificialAnalysisApiKey ? { artificialAnalysisApiKey } : {}),
    force: true,
    ...(openRouterApiKey ? { openRouterApiKey } : {}),
  });
  return getExternalRoutingPriorsStatus(ctx);
}

export async function setArtificialAnalysisApiKey(
  ctx: FounderRuntimeContext,
  input: unknown,
): Promise<ExternalRoutingPriorsStatusViewV1> {
  const rawKey = isRecord(input) ? input["apiKey"] : input;
  if (rawKey === null || rawKey === undefined || rawKey === "") {
    await rtDeleteArtificialAnalysisCredential(ctx);
    return getExternalRoutingPriorsStatus(ctx);
  }
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new TypeError("Artificial Analysis API key must be a string.");
  }
  await rtWriteArtificialAnalysisCredential(ctx, rawKey);
  if (ctx.state.founderState.loadExternalRoutingPriorsEnabled()) {
    await refreshExternalRoutingPriors(ctx).catch(() => undefined);
  }
  return getExternalRoutingPriorsStatus(ctx);
}

export async function rtReadProviderCredential(
  ctx: FounderRuntimeContext,
  providerId: Exclude<FounderProviderId, "ollama">,
  configurationDigest?: string,
): Promise<string> {
  if (providerId === "teyrin") {
    const licence = await ctx.state.planModels?.licence();
    if (!licence) {
      throw new Error(
        "This computer has no Teyrin plan. Choose another model.",
      );
    }
    return licence;
  }
  try {
    const decrypted = ctx.state.encryption.decryptString(
      await readFile(rtProviderCredentialPath(ctx, providerId)),
    );
    if (providerId === "generic") {
      if (!configurationDigest) {
        throw new Error("Missing generic provider configuration binding.");
      }
      const value = JSON.parse(decrypted) as Record<string, unknown>;
      if (
        value.version !== "generic-provider-key-binding-v1" ||
        value.configurationDigest !== configurationDigest ||
        typeof value.apiKey !== "string" ||
        !value.apiKey
      ) {
        throw new Error("Generic provider consent no longer matches.");
      }
      return value.apiKey;
    }
    const apiKey = decrypted;
    if (!apiKey) throw new Error("empty credential");
    return apiKey;
  } catch {
    throw new Error(
      "The selected provider is not configured. Add its API key in Models before starting a chat.",
    );
  }
}

const MAX_CONCURRENT_DUCKDUCKGO_REQUESTS = 2;
const DUCKDUCKGO_MIN_LAUNCH_SPACING_MS = 90;
let activeDuckDuckGoRequests = 0;
let lastDuckDuckGoLaunchAt = 0;
const duckDuckGoWaitQueue: Array<() => void> = [];

async function sleepAbortable(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new WebResearchSessionError("Research was cancelled.", "cancelled");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new WebResearchSessionError("Research was cancelled.", "cancelled"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function acquireDuckDuckGoSlot(
  signal: AbortSignal | undefined,
): Promise<() => void> {
  if (signal?.aborted) {
    throw new WebResearchSessionError("Research was cancelled.", "cancelled");
  }
  if (activeDuckDuckGoRequests >= MAX_CONCURRENT_DUCKDUCKGO_REQUESTS) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = duckDuckGoWaitQueue.indexOf(onGrant);
        if (idx >= 0) duckDuckGoWaitQueue.splice(idx, 1);
        reject(
          new WebResearchSessionError("Research was cancelled.", "cancelled"),
        );
      };
      const onGrant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      duckDuckGoWaitQueue.push(onGrant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  activeDuckDuckGoRequests += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeDuckDuckGoRequests = Math.max(0, activeDuckDuckGoRequests - 1);
    const next = duckDuckGoWaitQueue.shift();
    if (next) next();
  };
  try {
    const now = Date.now();
    const waitMs =
      lastDuckDuckGoLaunchAt + DUCKDUCKGO_MIN_LAUNCH_SPACING_MS - now;
    if (waitMs > 0) {
      await sleepAbortable(waitMs, signal);
    }
    lastDuckDuckGoLaunchAt = Date.now();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function wrapPacedDuckDuckGoAdapter(
  adapter: ResearchFabricModule.ResearchProviderAdapter,
): ResearchFabricModule.ResearchProviderAdapter {
  return {
    id: adapter.id,
    kind: adapter.kind,
    async *execute(request, credentials, executionOptions) {
      const release = await acquireDuckDuckGoSlot(executionOptions?.signal);
      try {
        for await (const event of adapter.execute(
          request,
          credentials,
          executionOptions,
        )) {
          yield event;
        }
      } finally {
        release();
      }
    },
  };
}

function formatRankedEvidenceContent(
  ranked: ResearchFabricModule.RankedResearchEvidenceV1,
): string {
  const baseSnippet = ranked.evidence.content.trim();
  const fetched = ranked.fetchedPage;
  if (!fetched || !fetched.content.trim()) {
    return baseSnippet.slice(0, 2_000);
  }
  const cleanPageText = fetched.content.replace(/\s+/gu, " ").trim();
  const authorityTag =
    ranked.sourceAuthority === "first_party"
      ? "[Primary source]"
      : ranked.sourceAuthority === "reference"
        ? "[Reference source]"
        : "[Web source]";
  const snippetPart = baseSnippet
    ? `${authorityTag} ${baseSnippet}`
    : authorityTag;
  const remainingChars = Math.max(0, 2_000 - snippetPart.length - 14);
  if (remainingChars < 120) {
    return snippetPart.slice(0, 2_000);
  }
  const excerpt = cleanPageText.slice(0, remainingChars).trim();
  if (!excerpt || snippetPart.includes(excerpt.slice(0, 80))) {
    return snippetPart.slice(0, 2_000);
  }
  return `${snippetPart}\n\nExcerpt: ${excerpt}`.slice(0, 2_000);
}

const PAID_RESEARCH_PROVIDERS = new Set<ResearchProviderKind>([
  "brave",
  "openrouter",
  "perplexity",
  "tavily",
  "firecrawl",
]);

function researchUsageProviderName(providerId: ResearchProviderKind): string {
  switch (providerId) {
    case "brave":
      return "Brave Search";
    case "openrouter":
      return "OpenRouter web search";
    case "perplexity":
      return "Perplexity web search";
    case "tavily":
      return "Tavily web search";
    case "firecrawl":
      return "Firecrawl web search";
    case "duckduckgo":
      return "DuckDuckGo web search";
  }
}

/**
 * Adds what a paid search cost to the usage log, so it counts towards today's
 * spend and the rolling limits like any other model call.
 */
function recordResearchUsage(
  ctx: FounderRuntimeContext,
  adapter: ResearchFabricModule.ResearchProviderAdapter,
  taskId: string,
  providerId: ResearchProviderKind,
): ResearchFabricModule.ResearchProviderAdapter {
  return {
    id: adapter.id,
    kind: adapter.kind,
    async *execute(request, credentials, options) {
      let recordedUsage = false;
      let completedOrYielded = false;
      const providerLabel = researchUsageProviderName(providerId);
      for await (const event of adapter.execute(
        request,
        credentials,
        options,
      )) {
        if (event.type === "research.usage") {
          recordedUsage = true;
          try {
            if (typeof ctx.state.usageLog?.recordRound === "function") {
              ctx.state.usageLog.recordRound({
                attemptStatus: "completed",
                costClass:
                  event.usage.costUsd !== undefined
                    ? "provider_reported"
                    : "unpriced",
                inputTokens: event.usage.promptTokens,
                knownCostUsd: event.usage.costUsd ?? 0,
                model: event.usage.model,
                outputTokens: event.usage.completionTokens,
                provider: providerLabel,
                roundId: `${taskId}_search_${request.id}`,
                runId: taskId,
              });
            } else {
              ctx.state.usageLog?.record({
                completionTokens: event.usage.completionTokens,
                ...(event.usage.costUsd !== undefined
                  ? { costUsd: event.usage.costUsd }
                  : {}),
                model: event.usage.model,
                promptTokens: event.usage.promptTokens,
                provider: providerLabel,
                runId: taskId,
                spendProvenance:
                  event.usage.costUsd !== undefined
                    ? "provider_reported"
                    : "unknown_reserved",
              });
            }
          } catch {
            // The search result still stands if the log cannot be written.
          }
          continue;
        }
        if (
          event.type === "research.source" ||
          event.type === "research.completed"
        ) {
          completedOrYielded = true;
        }
        yield event;
      }
      if (
        completedOrYielded &&
        !recordedUsage &&
        PAID_RESEARCH_PROVIDERS.has(providerId)
      ) {
        try {
          if (typeof ctx.state.usageLog?.recordRound === "function") {
            ctx.state.usageLog.recordRound({
              attemptStatus: "completed",
              costClass: "unpriced",
              inputTokens: 0,
              model: providerId,
              outputTokens: 0,
              provider: providerLabel,
              roundId: `${taskId}_search_${request.id}_unpriced`,
              runId: taskId,
            });
          } else {
            ctx.state.usageLog?.record({
              completionTokens: 0,
              model: providerId,
              promptTokens: 0,
              provider: providerLabel,
              runId: taskId,
              spendProvenance: "unknown_reserved",
            });
          }
        } catch {
          // The search result still stands if the log cannot be written.
        }
      }
    },
  };
}

async function executeSingleResearchQuery(
  adapter: ResearchFabricModule.ResearchProviderAdapter,
  request: {
    readonly contractVersion: "2026-08-13";
    readonly domains?: readonly string[];
    readonly id: string;
    readonly mode: "grounded";
    readonly providerId: ResearchProviderKind;
    readonly query: string;
    readonly recencyDays?: number;
    readonly taskId: string;
  },
  apiKey: string,
  signal: AbortSignal | undefined,
): Promise<readonly ResearchEvidence[]> {
  const collected: ResearchEvidence[] = [];
  for await (const event of adapter.execute(request, { apiKey }, { signal })) {
    if (event.type === "research.source") {
      collected.push(event.evidence);
    }
  }
  return collected;
}

export async function rtSearchResearch(
  ctx: FounderRuntimeContext,
  query: string,
  taskId: string,
  requested: "auto" | ResearchProviderKind | undefined,
  evidencePlan: EvidencePlanDecisionV1,
  signal?: AbortSignal,
  webOptions?: WebSearchOptionsV1,
  timeoutMsOverride?: number,
  allowBuiltInFallback = false,
  executionContext?: {
    readonly allowMultiQueryFanOut?: boolean;
    readonly fastGeneralChat?: boolean;
    readonly intent?: string;
  },
): Promise<readonly FounderChatEvidenceSource[]> {
  let primaryProviderId = rtResolveResearchProvider(ctx, requested);
  const canFallbackToBuiltIn =
    allowBuiltInFallback || requested === undefined || requested === "auto";
  // OpenRouter's web search needs a permitted model that can run it.
  const openRouterSearchReady =
    rtHasProviderCredential(ctx, "openrouter") &&
    (await rtCatalogueStore(ctx).permittedWebSearchModelIds()).length > 0;
  if (
    primaryProviderId === "openrouter" &&
    canFallbackToBuiltIn &&
    !openRouterSearchReady
  ) {
    primaryProviderId = "duckduckgo";
  }
  const searchOptions: WebSearchOptionsV1 = webOptions ?? {
    domains: [],
    maxResults: evidencePlan.limits.maxResults,
  };
  if (searchOptions.maxResults > evidencePlan.limits.maxResults) {
    throw new Error(
      "The public-web result limit cannot be increased in a chat round.",
    );
  }
  if (
    evidencePlan.queryClassification !== "public" &&
    evidencePlan.queryClassification !== "internal"
  ) {
    throw new Error("Web research is not eligible for the classified query.");
  }
  // Free first, then paid: the built-in search, then OpenRouter's.
  const candidateProviders: ResearchProviderKind[] = [primaryProviderId];
  if (canFallbackToBuiltIn) {
    for (const fallback of ["duckduckgo", "openrouter"] as const) {
      if (candidateProviders.includes(fallback)) continue;
      if (fallback === "openrouter" && !openRouterSearchReady) continue;
      candidateProviders.push(fallback);
    }
  }
  const effectiveTimeoutMs = Math.max(
    1,
    Math.min(
      evidencePlan.limits.timeoutMs,
      timeoutMsOverride ?? evidencePlan.limits.timeoutMs,
    ),
  );
  const researchFabric = await import("@teyrin/research-fabric");
  const allowMultiQueryFanOut =
    executionContext?.allowMultiQueryFanOut !== false;
  const fastGeneralChat = executionContext?.fastGeneralChat === true;
  const shouldParallel =
    effectiveTimeoutMs >= 1_500 &&
    !fastGeneralChat &&
    researchFabric.shouldUseParallelWebResearchV1(query, {
      ...(executionContext?.intent ? { intent: executionContext.intent } : {}),
      ...(searchOptions.recencyDays !== undefined
        ? { recencyDays: searchOptions.recencyDays }
        : {}),
    });

  let lastError: unknown;
  for (
    let candidateIndex = 0;
    candidateIndex < candidateProviders.length;
    candidateIndex += 1
  ) {
    const providerId = candidateProviders[candidateIndex]!;
    const hasNextFallback = candidateIndex < candidateProviders.length - 1;
    if (signal?.aborted) {
      throw new WebResearchSessionError("Research was cancelled.", "cancelled");
    }
    const request = {
      contractVersion: "2026-08-13" as const,
      id: `research_${randomUUID()}`,
      mode: "grounded" as const,
      providerId,
      query,
      ...(searchOptions.domains.length > 0
        ? { domains: [...searchOptions.domains] }
        : {}),
      ...(searchOptions.recencyDays !== undefined
        ? { recencyDays: searchOptions.recencyDays }
        : {}),
      taskId,
    };
    const cacheKey = {
      policyFingerprint: rtResearchPolicyFingerprint(
        ctx,
        providerId,
        evidencePlan,
        searchOptions,
      ),
      request,
      scopeFingerprint: `${ctx.state.session.scope.tenantId}:${ctx.state.session.scope.userId}:${ctx.state.session.scope.workspaceId}`,
    };
    const cached = ctx.state.researchCache.get(cacheKey);
    if (cached && cached.length > 0) return toFounderEvidence(cached);

    let apiKey = "";
    if (providerId !== "duckduckgo") {
      try {
        apiKey =
          providerId === "openrouter"
            ? await rtReadProviderCredential(ctx, "openrouter")
            : ctx.state.encryption.decryptString(
                await readFile(rtResearchCredentialPath(ctx, providerId)),
              );
      } catch (credentialError) {
        lastError =
          credentialError instanceof Error
            ? credentialError
            : new Error(
                "Web search is unavailable. Connect OpenRouter or add an optional research-provider key in Models.",
              );
        if (hasNextFallback) continue;
        throw new Error(
          "Web search is unavailable. Connect OpenRouter or add an optional research-provider key in Models.",
          { cause: credentialError },
        );
      }
    }

    let rollingReservation:
      | { readonly reservedUsd: number; readonly release: () => void }
      | undefined;
    if (
      PAID_RESEARCH_PROVIDERS.has(providerId) &&
      typeof ctx.state.usageLog?.tryReserveRollingSpend === "function" &&
      typeof ctx.state.founderState?.loadRollingSpendCaps === "function"
    ) {
      const caps = ctx.state.founderState.loadRollingSpendCaps();
      const maxExposureUsd = Math.max(
        0.001,
        evidencePlan.limits.maxCostMilliUsd / 1_000,
      );
      const reservation = ctx.state.usageLog.tryReserveRollingSpend({
        caps,
        isKnownFree: false,
        maxExposureUsd,
        reservationId: request.id,
      });
      if (!reservation.ok) {
        const capError = new RollingSpendCapExceededError(reservation);
        lastError = capError;
        if (hasNextFallback) continue;
        throw capError;
      }
      rollingReservation = reservation;
    }

    try {
      const limits = {
        maxBytes: evidencePlan.limits.maxBytes,
        maxResults: searchOptions.maxResults,
        timeoutMs: effectiveTimeoutMs,
      };
      const rawAdapter = recordResearchUsage(
        ctx,
        await rtResearchAdapter(ctx, providerId, limits, {
          // Wikipedia only when OpenRouter's search is not the next backup.
          wikipediaBackup: !candidateProviders
            .slice(candidateIndex + 1)
            .includes("openrouter"),
        }),
        taskId,
        providerId,
      );
      const adapter =
        providerId === "duckduckgo"
          ? wrapPacedDuckDuckGoAdapter(rawAdapter)
          : rawAdapter;

      let evidence: FounderChatEvidenceSource[] = [];
      const useParallelForProvider =
        shouldParallel && !(fastGeneralChat && providerId === "openrouter");
      if (useParallelForProvider) {
        try {
          const parallelResult = await researchFabric.runParallelWebResearchV1({
            adapter,
            credentials: { apiKey },
            ...(searchOptions.domains.length > 0
              ? { domains: [...searchOptions.domains] }
              : {}),
            fetchPage: (fetchInput) =>
              ctx.state.fetchPublicResearchSource(fetchInput),
            limits,
            maxPageContentCharacters: 2_000,
            maxPageFetchConcurrency: 2,
            maxPageFetches: fastGeneralChat ? 0 : allowMultiQueryFanOut ? 2 : 1,
            maxQueries: fastGeneralChat ? 1 : allowMultiQueryFanOut ? 3 : 1,
            maxSearchConcurrency: providerId === "duckduckgo" ? 2 : 3,
            minQueries: fastGeneralChat ? 1 : allowMultiQueryFanOut ? 2 : 1,
            mode: "grounded",
            overallTimeoutMs: effectiveTimeoutMs,
            perFetchTimeoutMs: Math.max(
              500,
              Math.min(3_500, Math.floor(effectiveTimeoutMs * 0.35)),
            ),
            perQueryTimeoutMs: Math.max(
              800,
              Math.min(8_000, Math.floor(effectiveTimeoutMs * 0.7)),
            ),
            query,
            ...(searchOptions.recencyDays !== undefined
              ? { recencyDays: searchOptions.recencyDays }
              : {}),
            requestIdPrefix: request.id,
            ...(signal ? { signal } : {}),
            taskId,
          });
          evidence = parallelResult.rankedEvidence
            .slice(0, searchOptions.maxResults)
            .map((ranked) => ({
              citation: ranked.evidence.citation,
              classification: ranked.evidence.classification,
              content: formatRankedEvidenceContent(ranked),
              score: ranked.combinedScore,
            }));
        } catch (parallelError) {
          if (signal?.aborted) throw parallelError;
          // Do not double-hit an adapter that just failed when we can advance
          // straight to the next fallback provider (or single-query already ran).
          const isAdapterFailure =
            parallelError instanceof researchFabric.ResearchProviderError ||
            parallelError instanceof RollingSpendCapExceededError;
          if (hasNextFallback || !allowMultiQueryFanOut || isAdapterFailure) {
            throw parallelError;
          }
          // Graceful fallback to single-query search only for unexpected
          // fan-out errors when there is no backup provider.
          const fallbackItems = await executeSingleResearchQuery(
            adapter,
            request,
            apiKey,
            signal,
          );
          const rankedFallback =
            researchFabric.rankResearchEvidenceByAuthorityV1(
              fallbackItems.map((item) => ({
                evidence: item,
                matchedQueries: [query],
              })),
              query,
            );
          evidence = rankedFallback
            .slice(0, searchOptions.maxResults)
            .map((ranked) => ({
              citation: ranked.evidence.citation,
              classification: ranked.evidence.classification,
              content: ranked.evidence.content,
              score: ranked.combinedScore,
            }));
        }
      } else {
        const rawItems = await executeSingleResearchQuery(
          adapter,
          request,
          apiKey,
          signal,
        );
        const rankedSingle = researchFabric.rankResearchEvidenceByAuthorityV1(
          rawItems.map((item) => ({
            evidence: item,
            matchedQueries: [query],
          })),
          query,
        );
        evidence = rankedSingle
          .slice(0, searchOptions.maxResults)
          .map((ranked) => ({
            citation: ranked.evidence.citation,
            classification: ranked.evidence.classification,
            content: ranked.evidence.content,
            score: ranked.combinedScore,
          }));
      }

      // A search that found nothing (the search model can answer without
      // searching) tries the next engine instead of returning no sources.
      if (evidence.length === 0 && hasNextFallback) continue;
      if (evidence.length > 0) {
        ctx.state.researchCache.put(
          cacheKey,
          evidence.map((item) => ({
            citation: item.citation,
            classification: item.classification,
            content: item.content,
            provider: providerId,
            score: item.score,
          })),
          Math.min(evidencePlan.freshnessHorizonSeconds * 1_000, 60 * 60_000),
        );
      }
      return evidence;
    } catch (providerError) {
      if (signal?.aborted) throw providerError;
      lastError = providerError;
      if (hasNextFallback) continue;
      throw providerError;
    } finally {
      rollingReservation?.release();
    }
  }

  throw (
    lastError ??
    new Error("Live web search could not reach an available search provider.")
  );
}

export async function rtConfiguredGenericProvider(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderDefinition | undefined> {
  try {
    const decoded = ctx.state.encryption.decryptString(
      await readFile(rtGenericProviderConfigurationPath(ctx)),
    );
    const value = JSON.parse(decoded) as unknown;
    assertGenericProviderConfiguration(value);
    return createGenericProviderDefinitionFromConfiguration(value);
  } catch {
    return undefined;
  }
}

export function rtKnownResearchProfiles(
  ctx: FounderRuntimeContext,
): FounderProviderState["researchProfiles"] {
  // Prefer any search provider the owner added a key for, then the built-in
  // zero-key search (Exa's free hosted search, then DuckDuckGo), so web
  // search works out of the box and costs nothing. OpenRouter's web search
  // (paid, run by a small model) is the backup when OpenRouter is connected;
  // without it Wikipedia is the last resort.
  const planActive = Boolean(ctx.state.planModels?.current()?.endpoint);
  const definitions: readonly {
    readonly id: ResearchProviderKind;
    readonly provider: string;
  }[] = [
    { id: "brave", provider: "Brave Search" },
    { id: "perplexity", provider: "Perplexity" },
    { id: "tavily", provider: "Tavily" },
    { id: "firecrawl", provider: "Firecrawl" },
    {
      id: "duckduckgo",
      provider: planActive
        ? "Built-in (Teyrin Cloud via Brave Search/Tavily; fallback: Exa, DuckDuckGo, Wikipedia)"
        : "Built-in (Exa, DuckDuckGo, Wikipedia; plus Teyrin Cloud when signed in)",
    },
    { id: "openrouter", provider: "OpenRouter web search" },
  ];
  return definitions.map((profile) => ({
    ...profile,
    configured:
      profile.id === "duckduckgo"
        ? true
        : profile.id === "openrouter"
          ? rtHasProviderCredential(ctx, "openrouter")
          : rtHasResearchCredential(ctx, profile.id),
  }));
}

export function rtResolveResearchProvider(
  ctx: FounderRuntimeContext,
  requested: "auto" | ResearchProviderKind | undefined,
): ResearchProviderKind {
  const profiles = rtKnownResearchProfiles(ctx);
  if (requested && requested !== "auto") {
    const profile = profiles.find((candidate) => candidate.id === requested);
    if (!profile?.configured) {
      throw new Error(
        "The selected research provider is not configured. Add its key in Models before starting research.",
      );
    }
    return profile.id;
  }
  const configured = profiles.find((profile) => profile.configured);
  if (!configured) {
    throw new Error(
      "Web search is unavailable. Connect OpenRouter or add an optional research-provider key in Models.",
    );
  }
  return configured.id;
}

export async function rtResearchAdapter(
  ctx: FounderRuntimeContext,
  providerId: ResearchProviderKind,
  limits: {
    readonly maxBytes: number;
    readonly maxResults: number;
    readonly timeoutMs: number;
  },
  builtInOptions?: ResearchFabricModule.BuiltInSearchOptions,
) {
  switch (providerId) {
    case "brave":
      return ctx.state.createBraveAdapter(undefined, limits);
    case "duckduckgo": {
      let cloudSearch:
        | { readonly bearerToken: string; readonly serviceUrl: string }
        | undefined;
      if (typeof ctx.state.planModels?.cloudSearchAccess === "function") {
        try {
          const access = await ctx.state.planModels.cloudSearchAccess();
          if (
            access &&
            access.serviceUrl.startsWith("https://") &&
            access.bearerToken.trim()
          ) {
            cloudSearch = {
              bearerToken: access.bearerToken.trim(),
              serviceUrl: access.serviceUrl,
            };
          }
        } catch {
          // Proceed directly with zero-key built-in search if unavailable.
        }
      } else {
        const plan = ctx.state.planModels?.current();
        if (plan?.endpoint && ctx.state.planModels) {
          try {
            const origin = new URL(plan.endpoint).origin;
            const bearerToken = await ctx.state.planModels.licence();
            if (origin.startsWith("https://") && bearerToken.trim()) {
              cloudSearch = {
                bearerToken: bearerToken.trim(),
                serviceUrl: origin,
              };
            }
          } catch {
            // Proceed directly with zero-key built-in search if unavailable.
          }
        }
      }
      return ctx.state.createDuckDuckGoAdapter(undefined, limits, {
        ...builtInOptions,
        ...(cloudSearch ? { cloudSearch } : {}),
      });
    }
    case "firecrawl":
      return ctx.state.createFirecrawlAdapter(undefined, limits);
    case "openrouter": {
      const [model] = await rtCatalogueStore(ctx).permittedWebSearchModelIds();
      if (!model) {
        throw new Error(
          "Enable at least one OpenRouter model before using web search.",
        );
      }
      return ctx.state.createOpenRouterResearchAdapter(
        model,
        undefined,
        limits,
      );
    }
    case "perplexity":
      return ctx.state.createPerplexityAdapter(undefined, limits);
    case "tavily":
      return ctx.state.createTavilyAdapter(undefined, limits);
  }
}

export function rtResearchPolicyFingerprint(
  ctx: FounderRuntimeContext,
  providerId: ResearchProviderKind,
  evidencePlan: EvidencePlanDecisionV1,
  searchOptions?: WebSearchOptionsV1,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        classification: evidencePlan.queryClassification,
        consentPolicyVersion: evidencePlan.consentPolicyVersion,
        freshnessHorizonSeconds: evidencePlan.freshnessHorizonSeconds,
        limits: evidencePlan.limits,
        providerId,
        searchOptions,
        trust: "approved-fixed-origin",
      }),
      "utf8",
    )
    .digest("hex");
}

function applyProviderModelOverrides(
  definition: RuntimeProviderDefinition,
  discoveredModels: readonly string[] | undefined,
  defaultModel: string | undefined,
  excludedModels?: readonly string[] | undefined,
): RuntimeProviderDefinition {
  const baseModels = definition.policy.endpointProfile.permittedModels;
  // A built-in model the provider no longer lists has been retired. If it
  // lists none of them, the names may simply differ, so all are kept.
  const listed = baseModels.filter((model) =>
    discoveredModels?.includes(model),
  );
  const merged = [
    ...new Set([
      ...(listed.length > 0 ? listed : baseModels),
      ...(discoveredModels ?? []),
    ]),
  ];
  const excludedSet = new Set(excludedModels ?? []);
  const unexcluded =
    excludedSet.size > 0
      ? merged.filter((model) => !excludedSet.has(model))
      : merged;
  const active =
    unexcluded.length > 0 ? unexcluded : merged.length > 0 ? [merged[0]!] : [];
  const ordered =
    defaultModel && active.includes(defaultModel)
      ? [defaultModel, ...active.filter((model) => model !== defaultModel)]
      : active;
  if (
    ordered.length === baseModels.length &&
    ordered.every((model, index) => model === baseModels[index])
  ) {
    return definition;
  }
  return {
    ...definition,
    policy: {
      ...definition.policy,
      endpointProfile: {
        ...definition.policy.endpointProfile,
        permittedModels: ordered,
      },
    },
  };
}

export async function rtKnownProviderProfiles(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderState["profiles"]> {
  const [permittedOpenRouterModels, openRouterView] = await Promise.all([
    rtCatalogueStore(ctx)
      .permittedModelIds()
      .catch(() => [] as readonly string[]),
    rtCatalogueStore(ctx)
      .view()
      .catch(() => undefined),
  ]);
  const discoveredByProvider =
    ctx.state.founderState.loadProviderDiscoveredModels();
  const excludedByProvider =
    ctx.state.founderState.loadProviderExcludedModels();
  const defaultByProvider = ctx.state.founderState.loadProviderDefaultModels();
  const visible = BUILT_IN_FOUNDER_PROVIDERS.map((baseDef) => {
    const isOpenRouter = baseDef.id === "openrouter";
    const configuredDefault = isOpenRouter
      ? (defaultByProvider["openrouter"] ?? openRouterView?.defaultModelId)
      : defaultByProvider[baseDef.id];
    const discovered = isOpenRouter
      ? undefined
      : discoveredByProvider[baseDef.id];
    const baseOrOpenRouter =
      isOpenRouter && permittedOpenRouterModels.length > 0
        ? createOpenRouterProviderDefinition(permittedOpenRouterModels)
        : baseDef;
    const effectiveDef = applyProviderModelOverrides(
      baseOrOpenRouter,
      discovered?.models,
      configuredDefault,
      isOpenRouter ? undefined : excludedByProvider[baseDef.id],
    );
    const fetchedAt = isOpenRouter
      ? openRouterView?.fetchedAt
      : discovered?.fetchedAt;
    return rtProviderView(
      ctx,
      effectiveDef,
      rtHasProviderCredential(
        ctx,
        baseDef.id as Exclude<FounderProviderId, "ollama">,
      ),
      configuredDefault,
      undefined,
      fetchedAt,
    );
  });
  const plan = rtPlanProvider(ctx);
  if (plan) {
    const planDefault = defaultByProvider["teyrin"];
    visible.push(
      rtProviderView(
        ctx,
        applyProviderModelOverrides(plan, undefined, planDefault),
        true,
        planDefault,
      ),
    );
  }
  const generic = await rtConfiguredGenericProvider(ctx);
  if (generic) {
    const genericDefault = defaultByProvider["generic"];
    visible.push(
      rtProviderView(
        ctx,
        applyProviderModelOverrides(
          generic,
          undefined,
          genericDefault,
          excludedByProvider["generic"],
        ),
        rtHasProviderCredential(ctx, "generic"),
        genericDefault,
      ),
    );
  }
  const ollama = await rtOllamaProvider(ctx).catch(() => undefined);
  if (ollama) {
    const ollamaDefault = defaultByProvider["ollama"];
    visible.push(
      rtProviderView(
        ctx,
        applyProviderModelOverrides(
          ollama,
          undefined,
          ollamaDefault,
          excludedByProvider["ollama"],
        ),
        true,
        ollamaDefault,
      ),
    );
  }
  const defaultCliModels = ctx.state.founderState.loadLocalCliDefaultModels();
  const localClis = await ctx.runtime.listLocalClis(false).catch(() => []);
  for (const cli of localClis) {
    if (cli.installed) {
      const configuredDefault = defaultCliModels[cli.id];
      visible.push(
        rtProviderView(
          ctx,
          createLocalCliProviderDefinition(
            cli.id,
            configuredDefault,
            cli.models,
          ),
          true,
          configuredDefault,
          cli.models,
        ),
      );
    }
  }
  return withModelPrices(visible, openRouterView?.models ?? []);
}

/**
 * Sends one prepared request and returns the text of the reply.
 *
 * The review path needs a whole answer rather than a stream, and it needs to
 * choose which provider answers so that reviewers can come from different
 * families. Credentials stay here: the caller names a provider, never a key.
 */
/**
 * Resolves model-bound, zero-retention development destinations in main.
 * Credentials remain request-scoped closures and the returned bindings must
 * never cross IPC. Two different model families produce two different
 * immutable profile IDs and policy digests even though OpenRouter remains the
 * replaceable broker boundary.
 */
export async function developmentModelBindings(
  ctx: FounderRuntimeContext,
): Promise<readonly FounderDevelopmentModelBindingV1[]> {
  if (!rtHasProviderCredential(ctx, "openrouter")) return [];
  const enabled = await rtCatalogueStore(ctx).permittedModelsWithPricing();
  const models = selectReviewModels(enabled).slice(0, 3);
  return models.map((model) => {
    const definition = createOpenRouterDevelopmentProviderDefinition(model);
    const policy = definition.policy;
    const endpointPolicyDigest = createHash("sha256")
      .update(JSON.stringify(policy), "utf8")
      .digest("hex");
    return {
      adapter: ctx.state.createBoundedProviderAdapter({ policy }),
      credentials: async () => ({
        apiKey: await rtReadProviderCredential(ctx, "openrouter"),
      }),
      endpointPolicyDigest,
      modelFamily: model,
      profileId: policy.endpointProfile.id,
      providerId: "openrouter" as const,
    };
  });
}

/**
 * The provider routes configured now. OpenRouter's catalogue is kept fresh
 * in the background; we only wait briefly for an in-flight start-up refresh
 * when the request can actually use OpenRouter AND no cached catalogue exists
 * yet, so chats targeting DeepSeek/Claude/OpenAI/local models never stall.
 */
export async function rtConfiguredProviders(
  ctx: FounderRuntimeContext,
  options?: { readonly waitForOpenRouter?: boolean },
): Promise<RuntimeProviderDefinition[]> {
  let permittedOpenRouterModels = await rtCatalogueStore(ctx)
    .permittedModelIds()
    .catch(() => []);
  const pending = ctx.state.openRouterCatalogueRefresh;
  const shouldWaitForOpenRouter =
    options?.waitForOpenRouter !== false &&
    Boolean(pending) &&
    permittedOpenRouterModels.length === 0 &&
    rtHasProviderCredential(ctx, "openrouter");
  if (pending && shouldWaitForOpenRouter) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CATALOGUE_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    permittedOpenRouterModels = await rtCatalogueStore(ctx)
      .permittedModelIds()
      .catch(() => []);
  }
  const confidentialOptIn = new Set(
    ctx.runtime.getConfidentialCloudProviders(),
  );
  const withOwnerOptIn = (
    definition: RuntimeProviderDefinition,
  ): RuntimeProviderDefinition =>
    isConfidentialOptInProviderId(definition.id) &&
    confidentialOptIn.has(definition.id)
      ? withRuntimeConfidentialCloudOptIn(definition)
      : definition;
  const discoveredByProvider =
    ctx.state.founderState.loadProviderDiscoveredModels();
  const excludedByProvider =
    ctx.state.founderState.loadProviderExcludedModels();
  const defaultByProvider = ctx.state.founderState.loadProviderDefaultModels();
  const providers: RuntimeProviderDefinition[] = BUILT_IN_FOUNDER_PROVIDERS.map(
    (definition) => {
      const isOpenRouter = definition.id === "openrouter";
      const baseDef =
        isOpenRouter && permittedOpenRouterModels.length > 0
          ? createOpenRouterProviderDefinition(permittedOpenRouterModels)
          : definition;
      const withModels = applyProviderModelOverrides(
        baseDef,
        isOpenRouter ? undefined : discoveredByProvider[definition.id]?.models,
        defaultByProvider[definition.id],
        isOpenRouter ? undefined : excludedByProvider[definition.id],
      );
      return withOwnerOptIn(withModels);
    },
  ).filter((definition) =>
    rtHasProviderCredential(
      ctx,
      definition.id as Exclude<FounderProviderId, "ollama">,
    ),
  );
  const plan = rtPlanProvider(ctx);
  if (plan) {
    providers.push(
      withOwnerOptIn(
        applyProviderModelOverrides(
          plan,
          undefined,
          defaultByProvider["teyrin"],
        ),
      ),
    );
  }
  const generic = await rtConfiguredGenericProvider(ctx);
  if (generic && rtHasProviderCredential(ctx, "generic"))
    providers.push(
      withOwnerOptIn(
        applyProviderModelOverrides(
          generic,
          undefined,
          defaultByProvider["generic"],
          excludedByProvider["generic"],
        ),
      ),
    );
  const ollama = await rtOllamaProvider(ctx).catch(() => undefined);
  if (ollama) {
    providers.push(
      applyProviderModelOverrides(
        ollama,
        undefined,
        defaultByProvider["ollama"],
        excludedByProvider["ollama"],
      ),
    );
  }
  const defaultCliModels = ctx.state.founderState.loadLocalCliDefaultModels();
  const onboarding = ctx.state.founderState.loadOnboardingState();
  const approvedSet = new Set(onboarding.approvedProviders);
  const localClis = await ctx.runtime.listLocalClis(false).catch(() => []);
  for (const cli of localClis) {
    // OpenCode is a standalone competitor app and must never be registered
    // automatically as a Teyrin provider or invoked in the background.
    if (cli.id === "opencode-cli") continue;
    // Fail closed: an installed-but-unverified, expired, or unauthenticated CLI
    // must never be treated as authenticated or enter automatic routing.
    const verifiedAuth = cli.installed && cli.authStatus === "authenticated";
    const onboardingPermitted =
      !onboarding.completed || approvedSet.has(cli.id);
    if (verifiedAuth && onboardingPermitted) {
      providers.push(
        withOwnerOptIn(
          createLocalCliProviderDefinition(
            cli.id,
            defaultCliModels[cli.id],
            cli.models,
          ),
        ),
      );
    }
  }
  const disabledSet = new Set(ctx.state.founderState.loadDisabledProviders());
  return providers.filter((provider) => !disabledSet.has(provider.id));
}

const autonomousEvalInflight = new WeakMap<
  FounderRuntimeContext["state"],
  Promise<void>
>();

/**
 * Awaits all in-flight background catalogue refreshes and autonomous evaluations
 * during graceful shutdown so no file or SQLite handle remains open on Windows.
 */
export async function awaitBackgroundRefreshes(
  ctx: FounderRuntimeContext,
): Promise<void> {
  await Promise.allSettled([
    ctx.state.openRouterCatalogueRefresh,
    ctx.state.directProviderModelsRefresh,
    modelsDevRefreshInflight.get(ctx.state),
    autonomousEvalInflight.get(ctx.state),
  ]);
}

/**
 * Keeps provider catalogues fresh off the request path: OpenRouter's full
 * catalogue plus direct-provider model lists. Only providers the owner has
 * connected are queried, and only when their last discovery is old. When
 * enabled by the owner, newly discovered unverified models also enter the
 * bounded autonomous screening flow (without promoting unverified models into
 * production coding workers).
 */
export function startCatalogueRefresh(ctx: FounderRuntimeContext): void {
  if (ctx.state.catalogueTimer || ctx.state.closed) return;
  const tick = () => {
    if (ctx.state.closed) return;
    const refreshPromise = Promise.allSettled([
      rtRefreshOpenRouterCatalogueIfStale(ctx),
      rtRefreshDirectProviderModelsIfStale(ctx),
      rtRefreshModelsDevCatalogueIfStale(ctx),
      rtRefreshExternalPriorsIfStale(ctx),
    ]).then(async () => {
      if (ctx.state.closed) return;
      if (autonomousEvalInflight.has(ctx.state)) return;
      const policy = ctx.state.founderState.loadAutonomousEvalPolicy();
      if (!policy.enabled) return;
      const run = (async () => {
        try {
          if (ctx.state.closed) return;
          await ctx.runtime.runAutonomousModelEvaluation({
            triggeredBy: "automatic",
          });
        } catch {
          // Non-fatal background screening.
        }
      })();
      autonomousEvalInflight.set(ctx.state, run);
      try {
        await run;
      } finally {
        if (autonomousEvalInflight.get(ctx.state) === run) {
          autonomousEvalInflight.delete(ctx.state);
        }
      }
    });
    void refreshPromise.catch(() => undefined);
  };
  tick();
  ctx.state.catalogueTimer = setInterval(tick, CATALOGUE_CHECK_MS);
  ctx.state.catalogueTimer.unref?.();
}

/**
 * Refreshes the public Models.dev metadata cache off the request path when at
 * least one credentialled provider is connected and the cached snapshot is
 * missing or nearing expiry. Errors never break chat or direct discovery.
 */
export async function rtRefreshModelsDevCatalogueIfStale(
  ctx: FounderRuntimeContext,
): Promise<void> {
  if (ctx.state.closed) return;
  const existing = modelsDevRefreshInflight.get(ctx.state);
  if (existing) {
    await existing;
    return;
  }
  const refresh = (async () => {
    if (ctx.state.closed) return;
    const hasAnyCloudProvider = CREDENTIALLED_PROVIDER_IDS.some((id) =>
      rtHasProviderCredential(ctx, id),
    );
    if (!hasAnyCloudProvider) return;
    const store = rtCatalogueStore(ctx);
    if (await store.modelsDevFreshFor(CATALOGUE_REFRESH_AHEAD_MS)) return;
    if (ctx.state.closed) return;
    const now = ctx.state.now();
    const backoff = modelsDevDiscoveryBackoff.get(ctx.state);
    if (
      backoff &&
      now - backoff.lastAttemptAt <
        directDiscoveryBackoffMs(backoff.consecutiveFailures)
    ) {
      return;
    }
    try {
      if (ctx.state.closed) return;
      await store.refreshModelsDev();
      modelsDevDiscoveryBackoff.delete(ctx.state);
    } catch {
      modelsDevDiscoveryBackoff.set(ctx.state, {
        consecutiveFailures: (backoff?.consecutiveFailures ?? 0) + 1,
        lastAttemptAt: now,
      });
    }
  })();
  modelsDevRefreshInflight.set(ctx.state, refresh);
  try {
    await refresh;
  } finally {
    if (modelsDevRefreshInflight.get(ctx.state) === refresh) {
      modelsDevRefreshInflight.delete(ctx.state);
    }
  }
}

export async function rtRefreshOpenRouterCatalogueIfStale(
  ctx: FounderRuntimeContext,
): Promise<void> {
  if (ctx.state.closed) return;
  if (ctx.state.openRouterCatalogueRefresh) {
    await ctx.state.openRouterCatalogueRefresh;
    return;
  }
  const refresh = (async () => {
    if (ctx.state.closed) return;
    const store = rtCatalogueStore(ctx);
    if (await store.freshFor(CATALOGUE_REFRESH_AHEAD_MS)) return;
    if (ctx.state.closed) return;
    if (!rtHasProviderCredential(ctx, "openrouter")) return;
    try {
      if (ctx.state.closed) return;
      await store.refresh(await rtReadProviderCredential(ctx, "openrouter"));
    } catch (error) {
      // Keep the fail-closed behaviour when the provider cannot be refreshed.
      // Record the redacted, provider-attributed failure so diagnostics never lose it.
      recordChatFailure("catalogue_refresh", error, {
        dispatched: true,
        providerId: "openrouter",
        providerLabel: "OpenRouter",
        stage: "catalogue_refresh",
      });
    }
  })();
  ctx.state.openRouterCatalogueRefresh = refresh;
  try {
    await refresh;
  } finally {
    if (ctx.state.openRouterCatalogueRefresh === refresh) {
      ctx.state.openRouterCatalogueRefresh = undefined;
    }
  }
}

/**
 * Refreshes direct-provider model lists whose last successful discovery is
 * older than `PROVIDER_MODELS_REFRESH_MS`. Runs at most once at a time and
 * never touches a provider the owner has not connected.
 */
export async function rtRefreshDirectProviderModelsIfStale(
  ctx: FounderRuntimeContext,
): Promise<void> {
  if (ctx.state.closed) return;
  if (ctx.state.directProviderModelsRefresh) {
    await ctx.state.directProviderModelsRefresh;
    return;
  }
  const refresh = (async () => {
    if (ctx.state.closed) return;
    const discovered = ctx.state.founderState.loadProviderDiscoveredModels();
    const backoffMap = directDiscoveryBackoffMap(ctx);
    const now = ctx.state.now();
    const due = CREDENTIALLED_PROVIDER_IDS.filter((providerId) => {
      if (!LIVE_DISCOVERABLE_PROVIDER_IDS.has(providerId)) return false;
      if (!rtHasProviderCredential(ctx, providerId)) return false;
      const backoff = backoffMap.get(providerId);
      if (
        backoff &&
        now - backoff.lastAttemptAt <
          directDiscoveryBackoffMs(backoff.consecutiveFailures)
      ) {
        return false;
      }
      const fetchedAt = discovered[providerId]?.fetchedAt;
      const parsed = fetchedAt ? Date.parse(fetchedAt) : Number.NaN;
      return (
        !Number.isFinite(parsed) || now - parsed >= PROVIDER_MODELS_REFRESH_MS
      );
    });
    if (ctx.state.closed) return;
    await Promise.allSettled(
      due.map((providerId) => refreshSingleProviderModels(ctx, providerId)),
    );
  })();
  ctx.state.directProviderModelsRefresh = refresh;
  try {
    await refresh;
  } finally {
    if (ctx.state.directProviderModelsRefresh === refresh) {
      ctx.state.directProviderModelsRefresh = undefined;
    }
  }
}

export async function* rtStreamOllamaRoute(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  policy: ModelExecutionPolicyV2,
  provider: ModelFabricModule.ProviderAdapter,
  request: ModelRequest,
  apiKey: string,
  streamOptions?: {
    readonly maxCompletionTokens?: number;
    readonly maxPromptTokens?: number;
    readonly maxWallClockMs?: number;
    readonly signal?: AbortSignal;
    readonly thinkingStallTimeoutMs?: number;
  },
): AsyncIterable<ModelEvent> {
  const lease = await ctx.state.localResources.acquireModelLease({
    modelId: request.model,
    providerId: "ollama",
    reason: "ollama_chat_stream",
    ...(streamOptions?.maxPromptTokens !== undefined
      ? { requestedContextTokens: streamOptions.maxPromptTokens }
      : {}),
    ...(streamOptions?.signal ? { signal: streamOptions.signal } : {}),
  });
  try {
    const resourceSnapshot = ctx.state.localResources.getSnapshot();
    const modelParameterBillions = ctx.state.parseModelParameterBillions(
      request.model,
    );
    const safeModelContextTokens = ctx.state.resolveSafeLocalContextTokens({
      memoryPressure: lease.pressureLevelAtAcquire,
      ...(modelParameterBillions !== undefined
        ? { modelParameterBillions }
        : {}),
      requestedContextTokens: lease.allocatedContextTokens,
      totalMemoryGb: Math.max(1, resourceSnapshot.totalMemoryMb / 1024),
    });
    const safeLocalMaxPromptTokens = Math.min(
      lease.allocatedContextTokens,
      safeModelContextTokens,
    );
    const effectiveMaxPromptTokens = Math.min(
      policy.limits.maxPromptTokens,
      streamOptions?.maxPromptTokens !== undefined
        ? Math.min(streamOptions.maxPromptTokens, safeLocalMaxPromptTokens)
        : safeLocalMaxPromptTokens,
    );
    const effectiveStreamOptions = {
      ...streamOptions,
      maxPromptTokens: effectiveMaxPromptTokens,
    };

    const endpointUrl = new URL(policy.endpointProfile.endpoint);
    const isOllamaServer =
      endpointUrl.port === "11434" ||
      definition.displayName.toLowerCase().includes("ollama") ||
      ctx.state.usesCustomOllamaProbe;
    let nativeToolsSupported = true;
    if (isOllamaServer) {
      const showEndpoint = new URL("/api/show", endpointUrl.origin).toString();
      const caps = await ctx.state.probeOllamaModelCapabilities(request.model, {
        endpoint: showEndpoint,
        ...(effectiveStreamOptions.signal
          ? { signal: effectiveStreamOptions.signal }
          : {}),
      });
      nativeToolsSupported = ctx.state.supportsNativeToolCalling(
        "ollama",
        request.model,
        caps,
      );
    }

    const sanitizedRequest = sanitizeModelRequestInlineDataImages(request);

    if (
      nativeToolsSupported ||
      !sanitizedRequest.tools ||
      sanitizedRequest.tools.length === 0 ||
      sanitizedRequest.toolChoice === "none"
    ) {
      const fittedRequest = fitModelRequestToPromptTokenLimit(
        sanitizedRequest,
        effectiveMaxPromptTokens,
      );
      for await (const event of provider.stream(
        fittedRequest,
        { apiKey },
        effectiveStreamOptions,
      )) {
        lease.touch();
        yield event;
      }
      return;
    }

    // Non-tool-capable Ollama compatibility models cannot accept `tools` in
    // `/v1/chat/completions` JSON; route through Teyrin's nonce-tagged bridge.
    const nonce = randomBytes(4).toString("hex");
    const openTag = `<teyrin_tool_call_${nonce}>`;
    const closeTag = `</teyrin_tool_call_${nonce}>`;
    const buildCompatRequest = (source: ModelRequest): ModelRequest => {
      const rawCompatPrompt = ctx.state.formatModelRequestAsCliPrompt(source, {
        toolCallNonce: nonce,
      });
      const compatPrompt = fitCompatPromptTextToTokenLimit(
        rawCompatPrompt,
        effectiveMaxPromptTokens,
      );
      return {
        contractVersion: source.contractVersion,
        id: source.id,
        messages: [
          {
            content: [{ text: compatPrompt, type: "text" }],
            id: `${source.id}_ollama_compat`,
            role: "user",
            sourceTrust: "user",
          },
        ],
        model: source.model,
        ...(source.promptCache ? { promptCache: source.promptCache } : {}),
        requirements: {
          ...source.requirements,
          jsonSchema: false,
          toolCalling: false,
        },
        role: source.role,
        taskId: source.taskId,
      };
    };
    // Fit the structured request first (preserving latest user turn, active tool
    // output, and compact tool schemas) so the flattened CLI-style prompt fits
    // inside the clamped local context window cleanly.
    const fittedBaseRequest = fitModelRequestToPromptTokenLimit(
      sanitizedRequest,
      Math.max(512, Math.floor(effectiveMaxPromptTokens * 0.9)),
    );
    const compatRequest = buildCompatRequest(fittedBaseRequest);

    const filter = new ctx.state.ToolCallStreamFilter(openTag, closeTag);
    let rawText = "";
    let visibleText = "";
    let textDeltaIndex = 0;

    for await (const event of provider.stream(
      compatRequest,
      { apiKey },
      effectiveStreamOptions,
    )) {
      lease.touch();
      if (
        event.type === "response.started" ||
        event.type === "thinking_delta"
      ) {
        yield event;
        continue;
      }
      if (event.type === "response.failed") {
        yield event;
        return;
      }
      if (event.type === "response.delta") {
        rawText += event.delta.text;
        const filtered = filter.push(event.delta.text);
        if (filtered.length > 0) {
          visibleText += filtered;
          yield {
            delta: { text: filtered, type: "text" },
            index: textDeltaIndex++,
            requestId: request.id,
            type: "response.delta",
          };
        }
        continue;
      }
      if (event.type === "response.completed") {
        const flushed = filter.flushPending();
        if (flushed.length > 0) {
          visibleText += flushed;
          yield {
            delta: { text: flushed, type: "text" },
            index: textDeltaIndex,
            requestId: request.id,
            type: "response.delta",
          };
        }
        const fallbackCompletedText =
          rawText.length === 0
            ? event.content
                .filter(
                  (
                    block,
                  ): block is {
                    readonly text: string;
                    readonly type: "text";
                  } => block.type === "text",
                )
                .map((block) => block.text)
                .join("")
            : rawText;
        const toolCalls = parseOllamaBridgeToolCalls(
          fallbackCompletedText,
          request,
          openTag,
          closeTag,
        );
        const thinkingBlocks = event.content.filter(
          (block): block is ThinkingContentBlock => block.type === "thinking",
        );
        if (toolCalls.length > 0) {
          for (let index = 0; index < toolCalls.length; index += 1) {
            const toolCall = toolCalls[index]!;
            yield {
              index,
              name: toolCall.name,
              requestId: request.id,
              toolCallId: toolCall.id,
              type: "response.tool_call.started",
            };
            yield {
              index,
              requestId: request.id,
              toolCall,
              type: "response.tool_call.completed",
            };
          }
          yield {
            content: [
              ...thinkingBlocks,
              ...(visibleText.length > 0
                ? [{ text: visibleText, type: "text" as const }]
                : []),
              ...toolCalls,
            ],
            finishReason: "tool_call",
            model: event.model,
            occurredAt: event.occurredAt,
            provider: event.provider,
            requestId: event.requestId,
            type: "response.completed",
            usage: event.usage,
          };
          return;
        }
        const finalText =
          visibleText.length > 0
            ? visibleText
            : rawText.length === 0
              ? fallbackCompletedText
              : "";
        yield {
          content: [
            ...thinkingBlocks,
            ...(finalText.length > 0
              ? [{ text: finalText, type: "text" as const }]
              : []),
          ],
          finishReason:
            event.finishReason === "tool_call" ? "stop" : event.finishReason,
          model: event.model,
          occurredAt: event.occurredAt,
          provider: event.provider,
          requestId: event.requestId,
          type: "response.completed",
          usage: event.usage,
        };
        return;
      }
    }
  } finally {
    await lease.release().catch(() => undefined);
  }
}

export const OLLAMA_LOADED_MODELS_TTL_MS = 5_000;
export const OLLAMA_LOADED_MODELS_TIMEOUT_MS = 1_000;
const DEFAULT_LOOPBACK_OLLAMA_ORIGIN = "http://127.0.0.1:11434";

export interface OllamaLoadedModelInfoV1 {
  readonly expiresAt?: string;
  readonly name: string;
  readonly sizeBytes?: number;
  readonly sizeVramBytes?: number;
}

function isStrictLoopbackHost(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  return (
    lowered === "127.0.0.1" ||
    lowered === "localhost" ||
    lowered === "::1" ||
    lowered === "[::1]"
  );
}

/**
 * Resolves a strict loopback `http:` origin for Ollama `/api/ps`.
 * - Empty/undefined input defaults to `http://127.0.0.1:11434`.
 * - Any non-loopback host, non-http scheme, or embedded credential returns `undefined`.
 */
export function resolveStrictLoopbackOllamaPsOrigin(
  rawHost: string | undefined,
  resolveLoopbackOrigin?: (raw: string | undefined) => string | undefined,
): string | undefined {
  if (rawHost === undefined || rawHost.trim().length === 0) {
    return DEFAULT_LOOPBACK_OLLAMA_ORIGIN;
  }
  const trimmed = rawHost.trim();
  const candidate = resolveLoopbackOrigin
    ? resolveLoopbackOrigin(trimmed)
    : /^https?:\/\//iu.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
  if (!candidate) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    !isStrictLoopbackHost(parsed.hostname)
  ) {
    return undefined;
  }
  const port = parsed.port || "11434";
  const host =
    parsed.hostname === "::1" || parsed.hostname === "[::1]"
      ? "[::1]"
      : parsed.hostname.toLowerCase();
  return `http://${host}:${port}`;
}

function isSafeOllamaLoadedModelName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(name) &&
    !name.includes("..") &&
    !name.includes("//")
  );
}

/**
 * Loopback-only, read-only Ollama `/api/ps` probe returning models currently
 * resident in RAM/VRAM. Never probes non-loopback hosts and fails gracefully
 * to an empty list on timeout or error without logging secrets.
 */
export async function probeOllamaLoadedModels(options?: {
  readonly fetchImplementation?: typeof fetch;
  readonly host?: string;
  readonly resolveLoopbackOrigin?: (
    raw: string | undefined,
  ) => string | undefined;
  readonly timeoutMs?: number;
}): Promise<readonly OllamaLoadedModelInfoV1[]> {
  const origin = resolveStrictLoopbackOllamaPsOrigin(
    options?.host,
    options?.resolveLoopbackOrigin,
  );
  if (!origin) return [];
  const fetchFn = options?.fetchImplementation ?? fetch;
  const timeoutMs =
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.min(5_000, Math.trunc(options.timeoutMs))
      : OLLAMA_LOADED_MODELS_TIMEOUT_MS;
  try {
    const response = await fetchFn(`${origin}/api/ps`, {
      headers: { accept: "application/json" },
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as unknown;
    if (!isRecord(body) || !Array.isArray(body["models"])) return [];
    const results: OllamaLoadedModelInfoV1[] = [];
    for (const entry of body["models"]) {
      if (!isRecord(entry)) continue;
      const rawName =
        typeof entry["name"] === "string"
          ? entry["name"]
          : typeof entry["model"] === "string"
            ? entry["model"]
            : undefined;
      if (!isSafeOllamaLoadedModelName(rawName)) continue;
      const sizeBytes =
        typeof entry["size"] === "number" &&
        Number.isFinite(entry["size"]) &&
        entry["size"] >= 0
          ? entry["size"]
          : undefined;
      const sizeVramBytes =
        typeof entry["size_vram"] === "number" &&
        Number.isFinite(entry["size_vram"]) &&
        entry["size_vram"] >= 0
          ? entry["size_vram"]
          : undefined;
      const expiresAt =
        typeof entry["expires_at"] === "string" &&
        Number.isFinite(Date.parse(entry["expires_at"]))
          ? entry["expires_at"]
          : undefined;
      results.push({
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        name: rawName,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(sizeVramBytes !== undefined ? { sizeVramBytes } : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Runtime-cached loopback Ollama `/api/ps` probe (5s TTL) used by Auto routing
 * to prefer reusing an already-loaded eligible local model and avoid swap thrash.
 */
export async function rtProbeLoadedOllamaModels(
  ctx: FounderRuntimeContext,
  options?: {
    readonly fetchImplementation?: typeof fetch;
    readonly forceRefresh?: boolean;
  },
): Promise<ReadonlySet<string>> {
  const now = ctx.state.now();
  const cached = ctx.state.ollamaLoadedModelsCache;
  if (
    !options?.forceRefresh &&
    cached &&
    now - cached.at < OLLAMA_LOADED_MODELS_TTL_MS
  ) {
    return cached.models;
  }

  const loaded = new Set<string>();
  const resourceLoaded = ctx.state.localResources.getSnapshot().loadedModel;
  if (
    resourceLoaded &&
    resourceLoaded.providerId === "ollama" &&
    isSafeOllamaLoadedModelName(resourceLoaded.modelId)
  ) {
    loaded.add(resourceLoaded.modelId);
  }

  if (
    !ctx.state.usesCustomOllamaDiscovery ||
    options?.fetchImplementation !== undefined
  ) {
    const probed = await probeOllamaLoadedModels({
      ...(options?.fetchImplementation
        ? { fetchImplementation: options.fetchImplementation }
        : {}),
      host: process.env["OLLAMA_HOST"],
      resolveLoopbackOrigin: ctx.state.resolveLoopbackOllamaOrigin,
    });
    for (const entry of probed) {
      loaded.add(entry.name);
    }
  }

  ctx.state.ollamaLoadedModelsCache = { at: now, models: loaded };
  return loaded;
}

/**
 * The local Ollama model, if one is running. Looked up at most once a
 * minute and given 1.5 seconds, so routing never waits on a stalled port.
 */
export async function rtOllamaProvider(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderDefinition | undefined> {
  const cached = ctx.state.ollamaDiscovery;
  if (cached && Date.now() - cached.at < OLLAMA_DISCOVERY_TTL_MS)
    return cached.value;
  const value = await rtDiscoverOllamaProvider(ctx).catch(() => undefined);
  ctx.state.ollamaDiscovery = { at: Date.now(), value };
  return value;
}

export async function rtDiscoverOllamaProvider(
  ctx: FounderRuntimeContext,
): Promise<FounderProviderDefinition | undefined> {
  const isSafeSlug = (name: string): boolean =>
    !/embed|bge|e5-|gte-/iu.test(name) &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(name) &&
    !name.includes("..") &&
    !name.includes("//");

  const configuredOrigin = ctx.state.resolveLoopbackOllamaOrigin(
    process.env["OLLAMA_HOST"],
  );
  const ollamaModels = await ctx.state
    .discoverOllamaModels(
      (url, init) =>
        fetch(url, {
          ...init,
          signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS),
        }),
      configuredOrigin ? `${configuredOrigin}/api/tags` : undefined,
    )
    .catch(() => []);
  if (ollamaModels.length > 0) {
    ctx.state.ollamaModelSizes = new Map(
      ollamaModels
        .filter((candidate) => Number.isFinite(candidate.sizeBytes))
        .map((candidate) => [candidate.name, candidate.sizeBytes] as const),
    );
  }
  const validOllamaModels = ollamaModels
    .map((candidate) => candidate.name)
    .filter(isSafeSlug);

  // Discover non-Ollama local runtimes (MLX-LM, LM Studio, llama.cpp, Jan)
  // even when Ollama is running so none are masked by an early return.
  const discovered = !ctx.state.usesCustomOllamaDiscovery
    ? await ctx.runtime.discoverLocalModels(false).catch(() => undefined)
    : undefined;

  if (validOllamaModels.length > 0) {
    return createOllamaProviderDefinition(
      validOllamaModels,
      configuredOrigin
        ? { endpoint: `${configuredOrigin}/v1/chat/completions` }
        : undefined,
    );
  }

  if (ctx.state.usesCustomOllamaDiscovery) {
    return undefined;
  }

  const activeServer = discovered?.servers.find(
    (srv) => srv.running && srv.models.some((model) => isSafeSlug(model.id)),
  );
  if (!activeServer) return undefined;
  const serverModels = activeServer.models
    .map((model) => model.id)
    .filter(isSafeSlug);
  if (serverModels.length === 0) return undefined;
  return createOllamaProviderDefinition(serverModels, {
    displayName: `${activeServer.displayName} (local)`,
    endpoint: activeServer.chatCompletionsEndpoint,
  });
}

/** Adds the known price of each paid model, for the model picker. */
async function withModelPrices(
  profiles: FounderProviderState["profiles"],
  openRouterModels: readonly {
    readonly completionPerMillionTokens?: number;
    readonly modelId: string;
    readonly promptPerMillionTokens?: number;
  }[],
): Promise<FounderProviderState["profiles"]> {
  const { REVIEWED_MODEL_CATALOGUE_V1 } = await import("@teyrin/model-fabric");
  const prices = new Map<string, { input: number; output: number }>();
  for (const { model, pricing, provider } of REVIEWED_MODEL_CATALOGUE_V1) {
    if (pricing?.currency !== "USD") continue;
    prices.set(`${provider}|${model}`, {
      input: pricing.promptPerMillionTokens,
      output: pricing.completionPerMillionTokens,
    });
  }
  for (const model of openRouterModels) {
    if (
      model.promptPerMillionTokens === undefined ||
      model.completionPerMillionTokens === undefined
    ) {
      continue;
    }
    prices.set(`openrouter|${model.modelId}`, {
      input: model.promptPerMillionTokens,
      output: model.completionPerMillionTokens,
    });
  }
  return profiles.map((profile) =>
    profile.local || isLocalCliProviderId(profile.id) || !profile.modelEntries
      ? profile
      : {
          ...profile,
          modelEntries: profile.modelEntries.map((entry) => {
            const price = prices.get(`${profile.id}|${entry.id}`);
            return price ? { ...entry, price } : entry;
          }),
        },
  );
}

export function rtProviderView(
  ctx: FounderRuntimeContext,
  definition: RuntimeProviderDefinition,
  configured: boolean,
  configuredDefaultModel?: string,
  discoveredCliModels?: readonly {
    readonly contextTokens?: number;
    readonly id: string;
    readonly isDefault?: boolean;
    readonly label: string;
    readonly tier?: ModelQualityTier;
  }[],
  modelsFetchedAt?: string,
): FounderProviderState["profiles"][number] {
  const isCli = isLocalCliProviderId(definition.id);
  const effectiveDefaultModel =
    configuredDefaultModel &&
    definition.policy.endpointProfile.permittedModels.includes(
      configuredDefaultModel,
    )
      ? configuredDefaultModel
      : undefined;
  const modelEntries = isCli
    ? localCliModelsFor(
        definition.id,
        configuredDefaultModel,
        discoveredCliModels,
      ).map((entry) => ({
        id: entry.id,
        ...(entry.isDefault ? { isDefault: true } : {}),
        label: entry.label,
        tier: entry.tier,
      }))
    : definition.policy.endpointProfile.permittedModels.map((id) => ({
        id,
        ...(effectiveDefaultModel === id ? { isDefault: true } : {}),
        label:
          (definition.id === "teyrin"
            ? PLAN_MODEL_LABELS[id]
            : definition.id === "openrouter"
              ? OPENROUTER_ROUTER_LABELS[id]
              : undefined) ?? id,
        tier: inferModelTier({ model: id, providerId: definition.id }),
      }));
  const disabled = ctx.state.founderState
    .loadDisabledProviders()
    .includes(definition.id);
  return {
    configured,
    ...(effectiveDefaultModel
      ? { configuredDefaultModel: effectiveDefaultModel }
      : {}),
    ...(disabled ? { disabled: true } : {}),
    endpoint: definition.policy.endpointProfile.endpoint,
    guidance: isCli
      ? localCliGuidanceFor(definition.id)
      : providerGuidanceFor(definition.id),
    id: definition.id,
    local: definition.policy.endpointProfile.dataHandling.local,
    model: definition.policy.endpointProfile.permittedModels[0] ?? "",
    modelEntries,
    models: definition.policy.endpointProfile.permittedModels,
    ...(modelsFetchedAt ? { modelsFetchedAt } : {}),
    provider: definition.displayName,
    // A plan's licence is not a key the owner could add or replace.
    requiresCredential:
      definition.requiresCredential && definition.id !== "teyrin",
  };
}

/**
 * Unloads a local model gracefully across Ollama and external local runtimes
 * (MLX-LM, LM Studio, llama.cpp, Jan).
 */
export async function rtUnloadLocalModel(
  _ctx: FounderRuntimeContext,
  input: {
    readonly baseUrl?: string;
    readonly modelId: string;
    readonly serverId: "jan" | "llama-cpp" | "lm-studio" | "mlx-lm" | "ollama";
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly reason?: string; readonly unloaded: boolean }> {
  const { unloadLocalModelGracefully } = await import("@teyrin/model-fabric");
  return unloadLocalModelGracefully(input);
}
