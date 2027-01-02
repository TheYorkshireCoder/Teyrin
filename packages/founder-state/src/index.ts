import { chatName } from "./chat-name.js";
import {
  ConversationEventStore,
  type ConversationStateSnapshot,
} from "@teyrin/context-engine";
import { createHash, randomUUID } from "node:crypto";
import {
  CHAT_LOOP_LIMIT_CEILINGS_V1,
  assertChatRunRecordV1,
  type CanonicalScopeV2,
  type ChatRunRecordV1,
  type ContextTelemetryRecord,
  type JsonValue,
} from "@teyrin/contracts";
import type { WebResearchPreference } from "@teyrin/contracts";
import {
  stableJson,
  type LocalStateStore,
  type LocalStateTransaction,
} from "@teyrin/local-state";
import { MemoryEngine, type MemoryEngineTenantState } from "@teyrin/memory";

const MEMORY_TABLE = "memory.snapshot";
const CONVERSATION_TABLE = "conversation.snapshot";
const CONVERSATION_INDEX_TABLE = "conversation.index";
const CONVERSATION_INDEX_RESOURCE = "conversations";
const CONVERSATION_DELETIONS_RESOURCE = "deleted_conversations_v1";
const CONVERSATION_LIFECYCLE_TABLE = "conversation.lifecycle";
const CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE =
  "conversation.classification-attestation";
const CONTEXT_METADATA_TABLE = "context.metadata";
const PREFERENCES_TABLE = "founder.preferences";
/** Reboot settings: only the latest value of each is kept. */
const SETTINGS_TABLE = "founder.settings_v1";
const PROJECT_DECISIONS_TABLE = "founder.project_decisions_v1";
const PROJECT_DECISIONS_RESOURCE = "decisions";
const MAX_PROJECT_DECISIONS = 1_000;
const CHAT_RUN_TABLE = "chat.run.v1";
const CHAT_RUN_INDEX_TABLE = "chat.run.index.v1";
const CHAT_RUN_METADATA_TABLE = "chat.run.metadata.v1";
const COMPANION_CHAT_RECEIPT_TABLE = "companion.chat.receipt.v1";
const MAX_PERSISTED_TOOL_STEPS = 500;
const MAX_PERSISTED_CITATIONS = 64;
const MAX_PERSISTED_MEMORY_TELEMETRY = 32;
const MAX_PERSISTED_THINKING_CHARS = 131_072;
const MAX_MONTHLY_SPEND_ALERT_USD_CENTS = 10_000_000;
export const MAX_ROLLING_SPEND_CAP_USD_CENTS = 10_000_000;

export interface RollingSpendCapsV1 {
  readonly dailyUsdCents: number | null;
  readonly weeklyUsdCents: number | null;
  readonly monthlyUsdCents: number | null;
}

export const DEFAULT_ROLLING_SPEND_CAPS_V1: RollingSpendCapsV1 = {
  dailyUsdCents: null,
  weeklyUsdCents: null,
  monthlyUsdCents: null,
};
const VECTOR_CACHE_MEMORY_RESOURCE = "vector_cache_memory_v1";
const VECTOR_CACHE_CONVERSATION_RESOURCE = "vector_cache_conv_v1";
const CROSS_PROJECT_RECALL_RESOURCE = "cross_project_recall_v1";
const CROSS_PROJECT_RECALL_PROMPTED_RESOURCE =
  "cross_project_recall_prompted_v1";
const UNDONE_MEMORY_SOURCES_RESOURCE = "undone_memory_sources_v1";
const MAX_UNDONE_MEMORY_SOURCES = 1_000;
const GLOBAL_INSTRUCTIONS_RESOURCE = "global_instructions_v1";
const PROVIDER_DISCOVERED_MODELS_RESOURCE = "provider_discovered_models_v1";
const PROVIDER_EXCLUDED_MODELS_RESOURCE = "provider_excluded_models_v1";
const PROVIDER_DEFAULT_MODELS_RESOURCE = "provider_default_models_v1";
const ORCHESTRATION_ROUTES_RESOURCE = "orchestration_routes_v1";
const MAX_PERMITTED_MODELS_PER_PROVIDER = 2_000;

export interface AutonomousEvalPolicyV1 {
  readonly enabled: boolean;
  readonly maxCycleBudgetUsd: number;
  readonly maxWeeklyBudgetUsd: number;
}

export const DEFAULT_AUTONOMOUS_EVAL_POLICY_V1: AutonomousEvalPolicyV1 = {
  enabled: false,
  maxCycleBudgetUsd: 0.1,
  maxWeeklyBudgetUsd: 0.5,
};

export interface WorkforcePolicyV1 {
  readonly version: 1;
  /** When false (default), runs spend against loaded API/subscription credits without per-task dollar caps. */
  readonly taskBudgetEnabled?: boolean;
  readonly maxTaskBudgetUsd: number;
  readonly autoEscalate: boolean;
  readonly parallelExecution: boolean;
  readonly autoStartSmallPlanUsd: number;
  readonly currencyDisplay: "GBP" | "USD";
}

export const DEFAULT_WORKFORCE_POLICY_V1: WorkforcePolicyV1 = {
  version: 1,
  taskBudgetEnabled: false,
  maxTaskBudgetUsd: 1.0,
  autoEscalate: true,
  parallelExecution: true,
  autoStartSmallPlanUsd: 0.25,
  currencyDisplay: "USD",
};

export type UnitSystemV1 = "auto" | "metric" | "uk" | "us";
export type RegionalCurrencyDisplayV1 =
  "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
export type RegionalDateFormatV1 = "auto" | "dmy" | "iso" | "mdy";

export interface RegionalPreferencesV1 {
  readonly schemaVersion: 1;
  readonly unitSystem: UnitSystemV1;
  readonly regionCountry: string;
  readonly currencyDisplay: RegionalCurrencyDisplayV1;
  readonly dateFormat: RegionalDateFormatV1;
  readonly updatedAt?: string;
}

export const DEFAULT_REGIONAL_PREFERENCES_V1: RegionalPreferencesV1 = {
  schemaVersion: 1,
  unitSystem: "auto",
  regionCountry: "AUTO",
  currencyDisplay: "AUTO",
  dateFormat: "auto",
};

const REGIONAL_PREFERENCES_RESOURCE = "regional-preferences-v1";
const ALLOWED_UNIT_SYSTEMS = new Set<UnitSystemV1>([
  "auto",
  "uk",
  "metric",
  "us",
]);
const ALLOWED_REGIONAL_CURRENCIES = new Set<RegionalCurrencyDisplayV1>([
  "AUTO",
  "GBP",
  "USD",
  "EUR",
  "AUD",
  "CAD",
]);
const ALLOWED_DATE_FORMATS = new Set<RegionalDateFormatV1>([
  "auto",
  "dmy",
  "mdy",
  "iso",
]);

export function normalizeRegionalPreferencesV1(
  input: unknown,
  base: RegionalPreferencesV1 = DEFAULT_REGIONAL_PREFERENCES_V1,
): RegionalPreferencesV1 {
  const rawUpdatedAt = base.updatedAt;
  const baseUpdatedAt =
    typeof rawUpdatedAt === "string" &&
    rawUpdatedAt.trim().length > 0 &&
    Number.isFinite(Date.parse(rawUpdatedAt))
      ? rawUpdatedAt.trim()
      : undefined;
  const safeBase: RegionalPreferencesV1 = {
    schemaVersion: 1,
    unitSystem: ALLOWED_UNIT_SYSTEMS.has(base.unitSystem)
      ? base.unitSystem
      : "auto",
    regionCountry:
      base.regionCountry === "AUTO" || /^[A-Z]{2}$/u.test(base.regionCountry)
        ? base.regionCountry
        : "AUTO",
    currencyDisplay: ALLOWED_REGIONAL_CURRENCIES.has(base.currencyDisplay)
      ? base.currencyDisplay
      : "AUTO",
    dateFormat: ALLOWED_DATE_FORMATS.has(base.dateFormat)
      ? base.dateFormat
      : "auto",
    ...(baseUpdatedAt ? { updatedAt: baseUpdatedAt } : {}),
  };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return safeBase;
  }
  const record = input as Record<string, unknown>;
  const rawUnit = record["unitSystem"];
  const rawCountry = record["regionCountry"];
  const normalizedCountry =
    typeof rawCountry === "string" ? rawCountry.trim().toUpperCase() : "";
  const rawCurrency = record["currencyDisplay"];
  const normalizedCurrency =
    typeof rawCurrency === "string" ? rawCurrency.trim().toUpperCase() : "";
  const rawDateFormat = record["dateFormat"];
  const rawPatchUpdatedAt = record["updatedAt"];
  const updatedAt =
    typeof rawPatchUpdatedAt === "string" &&
    rawPatchUpdatedAt.trim().length > 0 &&
    Number.isFinite(Date.parse(rawPatchUpdatedAt))
      ? rawPatchUpdatedAt.trim()
      : safeBase.updatedAt;
  return {
    schemaVersion: 1,
    unitSystem:
      typeof rawUnit === "string" &&
      ALLOWED_UNIT_SYSTEMS.has(rawUnit as UnitSystemV1)
        ? (rawUnit as UnitSystemV1)
        : safeBase.unitSystem,
    regionCountry:
      normalizedCountry === "AUTO" || /^[A-Z]{2}$/u.test(normalizedCountry)
        ? normalizedCountry
        : safeBase.regionCountry,
    currencyDisplay: ALLOWED_REGIONAL_CURRENCIES.has(
      normalizedCurrency as RegionalCurrencyDisplayV1,
    )
      ? (normalizedCurrency as RegionalCurrencyDisplayV1)
      : safeBase.currencyDisplay,
    dateFormat:
      typeof rawDateFormat === "string" &&
      ALLOWED_DATE_FORMATS.has(rawDateFormat as RegionalDateFormatV1)
        ? (rawDateFormat as RegionalDateFormatV1)
        : safeBase.dateFormat,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

const WORKFORCE_POLICY_RESOURCE = "workforce-policy-v1";
const PERSISTENT_AGENTS_RESOURCE = "persistent-agents-v1";
const PERSISTENT_AGENT_MEMORIES_RESOURCE = "persistent-agent-memories-v1";
const PERSISTENT_AGENT_ACTIVITY_RESOURCE = "persistent-agent-activity-v1";
const CHIEF_OF_STAFF_STATE_RESOURCE = "chief-of-staff-state-v1";
const MAX_PERSISTENT_AGENTS = 50;
const MAX_PERSISTENT_AGENT_MEMORIES = 2_000;
const MAX_PERSISTENT_AGENT_ACTIVITIES = 500;
const PERSISTENT_AGENT_HARD_MAX_DELEGATION_DEPTH = 2;

export type PersistentAgentRoleTemplateId =
  | "chief_of_staff"
  | "personal_assistant"
  | "marketing_manager"
  | "sales_outreach"
  | "operations_admin"
  | "engineering_lead"
  | "research_scientist"
  | "business_analyst"
  | "qa_director"
  | "custom";

export type PersistentAgentMemoryScope =
  "agent_private" | "project" | "user_private";

export type PersistentAgentTriggerKind =
  | "manual"
  | "schedule"
  | "heartbeat_email"
  | "heartbeat_calendar"
  | "heartbeat_github"
  | "heartbeat_web"
  | "heartbeat_follow_ups"
  | "heartbeat_business";

export interface PersistentAgentTriggerView {
  readonly id: string;
  readonly kind: PersistentAgentTriggerKind;
  readonly enabled: boolean;
  readonly cooldownMinutes: number;
  readonly scheduleId?: string;
  readonly lastTriggeredAt?: string;
}

export interface PersistentAgentBudgetView {
  readonly maxCostUsdCentsPerRun: number;
  readonly maxCostUsdCentsPerDay: number;
  readonly maxRunsPerDay: number;
}

export interface PersistentAgentProfileView {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly roleTemplate: PersistentAgentRoleTemplateId;
  readonly purpose: string;
  readonly instructions: string;
  readonly responsibilities: readonly string[];
  readonly nonGoals: readonly string[];
  readonly assignedProjectIds: readonly string[];
  readonly permittedFolderIds: readonly string[];
  readonly approvedTools: readonly string[];
  readonly memoryScope: PersistentAgentMemoryScope;
  readonly sharedProjectMemoryIds: readonly string[];
  readonly budget: PersistentAgentBudgetView;
  readonly maxDelegationDepth: number;
  readonly triggers: readonly PersistentAgentTriggerView[];
  readonly status: "active" | "paused";
  readonly scheduleId?: string;
  readonly modelPreference?: {
    readonly providerId: string;
    readonly modelId: string;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRunAt?: string;
  readonly spentTodayUsdCents: number;
  readonly runsToday: number;
}

export interface PersistentAgentTemplateView {
  readonly roleTemplate: PersistentAgentRoleTemplateId;
  readonly label: string;
  readonly purpose: string;
  readonly defaultInstructions: string;
  readonly defaultResponsibilities: readonly string[];
  readonly defaultNonGoals: readonly string[];
  readonly defaultMemoryScope: PersistentAgentMemoryScope;
  readonly defaultBudget: PersistentAgentBudgetView;
  readonly defaultMaxDelegationDepth: number;
  readonly defaultApprovedTools: readonly string[];
}

export interface CreatePersistentAgentInput {
  readonly name: string;
  readonly roleTemplate: PersistentAgentRoleTemplateId;
  readonly purpose?: string;
  readonly instructions?: string;
  readonly responsibilities?: readonly string[];
  readonly nonGoals?: readonly string[];
  readonly assignedProjectIds?: readonly string[];
  readonly permittedFolderIds?: readonly string[];
  readonly approvedTools?: readonly string[];
  readonly memoryScope?: PersistentAgentMemoryScope;
  readonly sharedProjectMemoryIds?: readonly string[];
  readonly budget?: Partial<PersistentAgentBudgetView>;
  readonly maxDelegationDepth?: number;
  readonly triggers?: readonly PersistentAgentTriggerView[];
  readonly modelPreference?: {
    readonly providerId: string;
    readonly modelId: string;
  };
}

export type UpdatePersistentAgentInput = Partial<CreatePersistentAgentInput> & {
  readonly status?: "active" | "paused";
};

export interface PersistentAgentMemoryView {
  readonly id: string;
  readonly agentId: string;
  readonly scope: PersistentAgentMemoryScope;
  readonly projectId?: string;
  readonly content: string;
  readonly classification:
    "public" | "internal" | "confidential" | "restricted";
  readonly provenance: string;
  readonly createdAt: string;
}

export interface PersistentAgentActivityView {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly kind:
    | "run"
    | "briefing"
    | "delegation"
    | "trigger"
    | "permission_revoked"
    | "paused"
    | "resumed";
  readonly status: "completed" | "blocked" | "denied" | "failed";
  readonly summary: string;
  readonly costUsdCents: number;
  readonly delegatedByAgentId?: string;
  readonly createdAt: string;
}

export interface PersistentAgentRunResultView {
  readonly activity: PersistentAgentActivityView;
  readonly outputText: string;
  readonly blockedReason?: string;
}

export type ChiefOfStaffProposalStatus =
  | "pending"
  | "claimed"
  | "approved"
  | "blocked"
  | "interrupted"
  | "dismissed"
  | "completed"
  | "failed";

export type ChiefOfStaffSourceCoverageStatus =
  | "fresh"
  | "ok"
  | "off"
  | "paused"
  | "never_checked"
  | "stale"
  | "partial"
  | "failed"
  | "unavailable"
  | "not_connected"
  | "demo";

export interface ChiefOfStaffSourceCoverageView {
  readonly source: "inbox" | "calendar" | "commitments" | "specialists";
  readonly status: ChiefOfStaffSourceCoverageStatus;
  readonly detail?: string;
  readonly checkedAt?: string;
  readonly windowLabel?: string;
  readonly account?: string;
}

export interface ChiefOfStaffDelegationProposalView {
  readonly id: string;
  readonly targetAgentId?: string;
  readonly targetAgentName: string;
  readonly roleTemplate: PersistentAgentRoleTemplateId;
  readonly objective: string;
  readonly rationale: string;
  readonly estimatedCostUsdCents: number;
  readonly requiresOwnerApproval: true;
  readonly status?: ChiefOfStaffProposalStatus;
  readonly blockedReason?: string;
  readonly attemptId?: string;
  readonly resultId?: string;
  readonly resultSummary?: string;
  readonly hidden?: boolean;
}

export interface ChiefOfStaffBriefingSectionView {
  readonly kind: "today" | "waiting" | "commitments" | "moved" | "decisions";
  readonly title: string;
  readonly items: readonly string[];
}

export interface ChiefOfStaffBriefingView {
  readonly generatedAt: string;
  readonly agentId?: string;
  readonly headline?: string;
  readonly summary: string;
  readonly activeProjectCount: number;
  readonly activeSpecialistCount: number;
  readonly pendingInboxCount: number;
  readonly spentTodayUsdCents: number;
  readonly priorities: readonly string[];
  readonly sections?: readonly ChiefOfStaffBriefingSectionView[];
  readonly proposals: readonly ChiefOfStaffDelegationProposalView[];
  readonly dismissedProposalIds?: readonly string[];
  readonly usedAiSynthesis?: boolean;
  readonly coverage?: readonly ChiefOfStaffSourceCoverageView[];
}

export interface ChiefOfStaffProposalDecisionRecordV1 {
  readonly proposalId: string;
  readonly status:
    | "claimed"
    | "completed"
    | "blocked"
    | "interrupted"
    | "failed"
    | "dismissed";
  readonly decidedAt: string;
  readonly actor: "desktop" | "companion" | "owner";
  readonly summary?: string;
  readonly blockedReason?: string;
  readonly attemptId?: string;
  readonly resultId?: string;
  readonly claimedAt?: string;
  readonly completedAt?: string;
  readonly hidden?: boolean;
}

export interface ChiefOfStaffPersistedStateV1 {
  readonly version: 1;
  readonly latestBriefing: ChiefOfStaffBriefingView | null;
  readonly decisions: readonly ChiefOfStaffProposalDecisionRecordV1[];
}

function clampFinitePolicyUsd(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, value));
  return Number(clamped.toFixed(4));
}

/** Normalises and bounds-clamps a workforce policy patch or persisted record. */
export function normalizeWorkforcePolicy(
  input: unknown,
  base: WorkforcePolicyV1 = DEFAULT_WORKFORCE_POLICY_V1,
): WorkforcePolicyV1 {
  const safeBase: WorkforcePolicyV1 = {
    version: 1,
    taskBudgetEnabled:
      typeof base.taskBudgetEnabled === "boolean"
        ? base.taskBudgetEnabled
        : DEFAULT_WORKFORCE_POLICY_V1.taskBudgetEnabled,
    maxTaskBudgetUsd: clampFinitePolicyUsd(
      base.maxTaskBudgetUsd,
      0.05,
      50,
      DEFAULT_WORKFORCE_POLICY_V1.maxTaskBudgetUsd,
    ),
    autoEscalate:
      typeof base.autoEscalate === "boolean"
        ? base.autoEscalate
        : DEFAULT_WORKFORCE_POLICY_V1.autoEscalate,
    parallelExecution:
      typeof base.parallelExecution === "boolean"
        ? base.parallelExecution
        : DEFAULT_WORKFORCE_POLICY_V1.parallelExecution,
    autoStartSmallPlanUsd: clampFinitePolicyUsd(
      base.autoStartSmallPlanUsd,
      0,
      10,
      DEFAULT_WORKFORCE_POLICY_V1.autoStartSmallPlanUsd,
    ),
    currencyDisplay:
      base.currencyDisplay === "GBP" || base.currencyDisplay === "USD"
        ? base.currencyDisplay
        : DEFAULT_WORKFORCE_POLICY_V1.currencyDisplay,
  };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return safeBase;
  }
  const record = input as Record<string, unknown>;
  return {
    version: 1,
    taskBudgetEnabled:
      typeof record["taskBudgetEnabled"] === "boolean"
        ? record["taskBudgetEnabled"]
        : safeBase.taskBudgetEnabled,
    maxTaskBudgetUsd: clampFinitePolicyUsd(
      record["maxTaskBudgetUsd"],
      0.05,
      50,
      safeBase.maxTaskBudgetUsd,
    ),
    autoEscalate:
      typeof record["autoEscalate"] === "boolean"
        ? record["autoEscalate"]
        : safeBase.autoEscalate,
    parallelExecution:
      typeof record["parallelExecution"] === "boolean"
        ? record["parallelExecution"]
        : safeBase.parallelExecution,
    autoStartSmallPlanUsd: clampFinitePolicyUsd(
      record["autoStartSmallPlanUsd"],
      0,
      10,
      safeBase.autoStartSmallPlanUsd,
    ),
    currencyDisplay:
      record["currencyDisplay"] === "GBP" || record["currencyDisplay"] === "USD"
        ? record["currencyDisplay"]
        : safeBase.currencyDisplay,
  };
}

export interface OnboardingStateV1 {
  readonly approvedProviders: readonly string[];
  readonly completed: boolean;
  readonly completedAt?: string;
  readonly dismissed: boolean;
  readonly version: 1;
}
const MAX_VECTOR_CACHE_ENTRIES = 10_000;

export interface PersistedVectorCacheEntryV1 {
  readonly contentHash: string;
  readonly entityId: string;
  readonly modelId: string;
  readonly vector: readonly number[];
}

export interface UndoneMemorySourceEntryV1 {
  readonly conversationId: string;
  readonly messageHash: string;
  readonly normalizedFact: string;
  readonly suppressedAt: string;
}

export interface UndoneMemorySourcesStateV1 {
  readonly dismissedSensitiveHashes: readonly string[];
  readonly entries: readonly UndoneMemorySourceEntryV1[];
  readonly version: 1;
}

export interface PersistedMemorySavedV1 {
  readonly action: "added" | "superseded" | "updated";
  readonly messageHash?: string;
  readonly recordId: string;
  readonly scope: "user_private" | "workspace_private";
  readonly supersededIds?: readonly string[];
  readonly text: string;
}

export interface PersistedMemoryUsedV1 {
  readonly pinned?: boolean;
  readonly projectName?: string;
  readonly recordId: string;
  readonly scope: "user_private" | "workspace_private";
  readonly score?: number;
  readonly shortLabel?: string;
  readonly sourceConversationId?: string;
  readonly sourceConversationTitle?: string;
  readonly sourceDate?: string;
  readonly text: string;
}

export type PersistedToolStepStatusV1 =
  "completed" | "denied" | "failed" | "running";

export interface PersistedToolStepV1 {
  readonly argsPreview?: string;
  readonly durationMs?: number;
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly outputPreview?: string;
  readonly phase: "completed" | "proposed" | "running";
  readonly round: number;
  readonly status: PersistedToolStepStatusV1;
}

export interface ToolApprovalMigrationNoticeV1 {
  readonly dismissed: boolean;
  readonly migratedAt: string;
  readonly removedTools: readonly string[];
  readonly version: 1;
}

export interface PersistedRunRouteV1 {
  readonly displayName: string;
  readonly model: string;
  readonly providerId: string;
  readonly reason: string;
}

export interface PersistedCitationV1 {
  readonly claim?: string;
  readonly classification: string;
  readonly locator: string;
  readonly sourceId: string;
  readonly title: string;
}

export type PersistedRunAuthorV1 = "collaborator" | "owner";

export interface PersistedChatRunMetadataV1 {
  readonly assistantMessageId?: string;
  readonly author?: PersistedRunAuthorV1;
  readonly citations?: readonly PersistedCitationV1[];
  readonly memorySaved?: readonly PersistedMemorySavedV1[];
  readonly memoryUsed?: readonly PersistedMemoryUsedV1[];
  readonly route?: PersistedRunRouteV1;
  readonly thinking?: string;
  readonly toolSteps?: readonly PersistedToolStepV1[];
  readonly userMessageId?: string;
}

export type ProjectDecisionStatusV1 = "active" | "superseded";

export interface ProjectDecisionRecordV1 {
  readonly createdAt: string;
  readonly decision: string;
  readonly id: string;
  readonly projectId: string;
  readonly rationale: string;
  readonly sourceConversationId?: string;
  readonly status: ProjectDecisionStatusV1;
  readonly title: string;
  readonly updatedAt: string;
}

export interface SaveProjectDecisionInputV1 {
  readonly decision: string;
  readonly id?: string;
  readonly projectId?: string;
  readonly rationale: string;
  readonly sourceConversationId?: string;
  readonly status?: ProjectDecisionStatusV1;
  readonly title: string;
}

export interface UpdateProjectDecisionInputV1 {
  readonly decision?: string;
  readonly decisionId: string;
  readonly rationale?: string;
  readonly status?: ProjectDecisionStatusV1;
  readonly summary?: string;
  readonly title?: string;
}

export type ChatRunRecordWriteV1 = Omit<ChatRunRecordV1, "recordHash">;

export interface CompanionChatReceiptKeyV1 {
  readonly id: string;
  readonly requestDigest: string;
}

export interface CompanionChatReceiptV1 {
  readonly requestDigest: string;
  readonly runId: string;
  readonly conversationId: string;
}

export type FounderAppearancePreference = "dark" | "light" | "system";
export type FounderAutomaticMemoryPreference = "off" | "on";

export interface FounderChatLimitsPreference {
  readonly maxEstimatedCostUsdCents: number;
  readonly maxModelRounds?: number;
  readonly maxToolCalls: number;
  readonly maxToolCallsPerRound: number;
}

export interface FounderGitAuthorPreference {
  readonly email: string;
  readonly name: string;
}

export interface FounderCompanionConfigPreference {
  readonly enabled: boolean;
  readonly keepAwake: boolean;
  /** Whether phones may connect through the hosted link. Off until chosen. */
  readonly linkEnabled: boolean;
  readonly port: number;
  readonly runInTray: boolean;
  readonly startWithWindows: boolean;
}

export interface PersistedProviderDiscoveredModelsEntryV1 {
  readonly fetchedAt: string;
  readonly models: readonly string[];
}

export const PERSISTED_ROUTING_PRESETS = [
  "autonomous_value",
  "local_only",
  "cheapest_verified",
  "balanced",
  "maximum_quality",
  "subscription_first",
  "speed",
  "custom",
] as const;

export type PersistedRoutingPresetV1 =
  (typeof PERSISTED_ROUTING_PRESETS)[number];

export function isPersistedRoutingPreset(
  value: unknown,
): value is PersistedRoutingPresetV1 {
  return (
    typeof value === "string" &&
    (PERSISTED_ROUTING_PRESETS as readonly string[]).includes(value)
  );
}

export const EXECUTION_ENGINE_IDS = [
  "native",
  "opencode",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
  "antigravity-cli",
] as const;

export type ExecutionEngineIdV1 = (typeof EXECUTION_ENGINE_IDS)[number];

export interface PersistedRoutingRoleRefV1 {
  readonly model: string;
  readonly providerId: string;
}

export interface PersistedRoutingPolicyMigrationSnapshotV1 {
  readonly capturedAt: string;
  readonly legacyAutoRoutingMode?: "balanced" | "best_quality" | "lowest_cost";
  readonly legacyPreset?: PersistedRoutingPresetV1;
  readonly reason: "policy_reconciled" | "preset_reconciled";
  readonly v2Approach?: "auto" | "custom" | "manual";
  readonly v2Preset?: "balanced" | "economy" | "maximum";
}

export interface PersistedRoutingPolicyV2 {
  readonly approach: "auto" | "custom" | "manual";
  readonly customFallbacks: readonly PersistedRoutingRoleRefV1[];
  readonly customRoles: Readonly<Record<string, PersistedRoutingRoleRefV1>>;
  readonly manualFallbackAllowed: boolean;
  readonly manualSelection?: PersistedRoutingRoleRefV1;
  readonly migrationSnapshot?: PersistedRoutingPolicyMigrationSnapshotV1;
  readonly preset: "balanced" | "economy" | "maximum";
  readonly qualificationRecords: readonly Record<string, unknown>[];
  readonly shadowModeEnabled: boolean;
}

function legacyPresetToAutoRoutingMode(
  preset: PersistedRoutingPresetV1,
): "balanced" | "best_quality" | "lowest_cost" {
  return preset === "maximum_quality"
    ? "best_quality"
    : preset === "cheapest_verified" || preset === "autonomous_value"
      ? "lowest_cost"
      : "balanced";
}

function legacyPresetToV2Preset(
  preset: PersistedRoutingPresetV1,
): PersistedRoutingPolicyV2["preset"] {
  return preset === "maximum_quality"
    ? "maximum"
    : preset === "cheapest_verified" || preset === "autonomous_value"
      ? "economy"
      : "balanced";
}

function v2PresetToLegacyPreset(
  preset: PersistedRoutingPolicyV2["preset"],
): PersistedRoutingPresetV1 {
  return preset === "maximum"
    ? "maximum_quality"
    : preset === "economy"
      ? "cheapest_verified"
      : "balanced";
}

export const DEFAULT_ROUTING_POLICY_V2: PersistedRoutingPolicyV2 = {
  approach: "auto",
  customFallbacks: [],
  customRoles: {},
  manualFallbackAllowed: false,
  preset: "balanced",
  qualificationRecords: [],
  shadowModeEnabled: true,
};

export function isExecutionEngineId(
  value: unknown,
): value is ExecutionEngineIdV1 {
  return (
    typeof value === "string" &&
    (EXECUTION_ENGINE_IDS as readonly string[]).includes(value)
  );
}

export const REASONING_EFFORT_LEVELS = [
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export type ReasoningEffortV1 = (typeof REASONING_EFFORT_LEVELS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffortV1 {
  return (
    typeof value === "string" &&
    (REASONING_EFFORT_LEVELS as readonly string[]).includes(value)
  );
}

export interface PersistedOrchestrationRouteChoiceV1 {
  readonly engineId?: ExecutionEngineIdV1;
  readonly locked?: boolean;
  readonly model: string;
  readonly providerId: string;
  readonly reasoningEffort?: ReasoningEffortV1;
}

export interface PersistedOrchestrationRoutesV1 {
  readonly architect?: PersistedOrchestrationRouteChoiceV1;
  /** Lightweight background memory/checkpoint/summary work. */
  readonly background?: PersistedOrchestrationRouteChoiceV1;
  readonly cloudEscalation?: PersistedOrchestrationRouteChoiceV1;
  readonly localWorker?: PersistedOrchestrationRouteChoiceV1;
  readonly research?: PersistedOrchestrationRouteChoiceV1;
  readonly repair?: PersistedOrchestrationRouteChoiceV1;
  readonly specialist?: PersistedOrchestrationRouteChoiceV1;

  /** Independent reviewer; never forced to reuse the architect model. */
  readonly reviewer?: PersistedOrchestrationRouteChoiceV1;
}

const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const PROVIDER_ID_PATTERN = /^[a-z0-9_-]{1,32}$/u;
const MODEL_SLUG_PATTERN = /^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;

function isValidProviderSlug(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID_PATTERN.test(value);
}

function isValidModelSlug(value: unknown, maxLength = 200): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    MODEL_SLUG_PATTERN.test(value) &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

function isValidRollingSpendCapCents(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= MAX_ROLLING_SPEND_CAP_USD_CENTS)
  );
}

function parseRollingSpendCapCents(
  value: unknown,
  fallback: number | null,
): number | null {
  return isValidRollingSpendCapCents(value) ? value : fallback;
}

function assertRollingSpendCapCents(
  value: unknown,
  period: "daily" | "weekly" | "monthly",
): number | null {
  if (!isValidRollingSpendCapCents(value)) {
    throw new TypeError(`Rolling ${period} spend cap is invalid.`);
  }
  return value;
}

function assertChatLimitsPreference(
  value: unknown,
): asserts value is FounderChatLimitsPreference {
  const record = value as Record<string, unknown> | null;
  const within = (key: string, maximum: number) => {
    const candidate = record?.[key];
    return (
      typeof candidate === "number" &&
      Number.isSafeInteger(candidate) &&
      candidate >= 1 &&
      candidate <= maximum
    );
  };
  const roundsOk =
    record?.["maxModelRounds"] === undefined ||
    within("maxModelRounds", CHAT_LOOP_LIMIT_CEILINGS_V1.maxModelRounds);
  if (
    !roundsOk ||
    !within("maxToolCalls", CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCalls) ||
    !within(
      "maxToolCallsPerRound",
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCallsPerRound,
    ) ||
    !within(
      "maxEstimatedCostUsdCents",
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxEstimatedCostUsdCents,
    )
  ) {
    throw new TypeError("Chat limits are outside their allowed range.");
  }
}

export interface FounderContextMetadata {
  readonly cacheMetadata: JsonValue;
  readonly telemetry: readonly ContextTelemetryRecord[];
}

export interface FounderConversationSummary {
  readonly archived?: boolean;
  readonly conversationId: string;
  readonly customTitle?: boolean;
  /** Last time title, pinned, or archived metadata changed (separate from message updatedAt). */
  readonly metadataUpdatedAt?: string;
  /** Set once Teyrin has named the chat from its first message. */
  readonly namedFrom?: "message";
  readonly pinned: boolean;
  readonly projectId?: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface FounderDeletedConversationEntry {
  readonly conversationId: string;
  readonly deletedAt: string;
  readonly projectId?: string;
}

interface FounderConversationTombstone {
  readonly conversationId: string;
  readonly deletedAt: string;
  readonly reason: "user_deleted" | "user_restored";
  readonly workspaceId: string;
}

export type FounderPrincipalStateReadResult<T> =
  | { readonly status: "absent" }
  | {
      readonly revision?: number;
      readonly status: "present";
      readonly updatedAt?: string;
      readonly value: T;
    };

export interface FounderPrincipalStateStore {
  load<T>(resource: string): T | undefined;
  loadResult?<T>(resource: string): FounderPrincipalStateReadResult<T>;
  save<T>(resource: string, payload: T): void;
}

/**
 * Repository-owned encrypted persistence adapter for founder-alpha canonical
 * memory, conversation checkpoints, cache metadata and request telemetry.
 * The profile key and SQLite transaction boundary remain in LocalStateStore.
 */
export type FounderStateStore = FounderStateRepository;

/** How many runs keep a verified position, so a long run is not re-read whole. */
const MAX_VERIFIED_CHAT_RUNS = 32;

export class FounderStateRepository {
  /**
   * The newest record of each run whose whole chain this process has checked.
   * It is only trusted while the newest saved record is that same record, or
   * the direct successor of it, so a rolled back write can never be believed.
   */
  readonly #verifiedChatRuns = new Map<string, ChatRunRecordV1>();

  public constructor(
    private readonly localState: LocalStateStore,
    readonly scope: CanonicalScopeV2,
    private readonly principalState?: FounderPrincipalStateStore,
    private readonly projectId?: string,
  ) {}

  /**
   * Runs related founder-state updates in the same repository-owned SQLite
   * transaction. Callers receive only the narrow LocalState transaction
   * facade; they never receive a database handle or profile key.
   */
  public transaction<T>(
    operation: (transaction: LocalStateTransaction) => T,
  ): T {
    return this.localState.transaction(operation);
  }

  public loadMemory(): MemoryEngine {
    const memory = new MemoryEngine();
    let snapshot: MemoryEngineTenantState | undefined;
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result =
          this.principalState.loadResult<MemoryEngineTenantState>("memory");
        if (result.status === "present") {
          snapshot = result.value;
        } else if (result.status === "absent") {
          snapshot = this.#latest<MemoryEngineTenantState>(
            MEMORY_TABLE,
            "memory",
          );
        }
      } else {
        snapshot = this.principalState.load<MemoryEngineTenantState>("memory");
      }
    } else {
      snapshot = this.#latest<MemoryEngineTenantState>(MEMORY_TABLE, "memory");
    }
    if (!snapshot) return memory;
    if (snapshot.tenantId !== this.scope.tenantId) {
      throw new TypeError("Persisted memory does not match the active tenant.");
    }
    memory.restoreTenantState(snapshot);
    return memory;
  }

  /** Goes up whenever what is remembered is saved. */
  public memorySaves = 0;

  public saveMemory(memory: MemoryEngine): void {
    this.memorySaves += 1;
    const state = memory.exportTenantState(this.scope.tenantId);
    if (this.principalState) this.principalState.save("memory", state);
    else this.#append(MEMORY_TABLE, "memory", state);
  }

  public loadConversation(conversationId: string): ConversationEventStore {
    assertIdentifier(conversationId, "conversationId");
    if (this.#isConversationDeleted(conversationId)) {
      throw new TypeError("Conversation was deleted.");
    }
    const conversations = new ConversationEventStore();
    const snapshot = this.#latest<ConversationStateSnapshot>(
      CONVERSATION_TABLE,
      conversationId,
    );
    if (!snapshot) return conversations;
    if (
      snapshot.scope.tenantId !== this.scope.tenantId ||
      snapshot.scope.userId !== this.scope.userId ||
      snapshot.scope.workspaceId !== this.scope.workspaceId ||
      snapshot.conversationId !== conversationId
    ) {
      throw new TypeError(
        "Persisted conversation does not match the active scope.",
      );
    }
    conversations.restoreConversationState(snapshot);
    return conversations;
  }

  public loadConversationInTransaction(
    transaction: LocalStateTransaction,
    conversationId: string,
  ): ConversationEventStore {
    assertIdentifier(conversationId, "conversationId");
    const tombstone = transaction.latestHistory<FounderConversationTombstone>(
      CONVERSATION_LIFECYCLE_TABLE,
      this.scope,
      conversationId,
    )?.payload;
    if (tombstone?.reason === "user_deleted") {
      throw new TypeError("Conversation was deleted.");
    }
    const conversations = new ConversationEventStore();
    const snapshot = transaction.latestHistory<ConversationStateSnapshot>(
      CONVERSATION_TABLE,
      this.scope,
      conversationId,
    )?.payload;
    if (!snapshot) return conversations;
    if (
      snapshot.scope.tenantId !== this.scope.tenantId ||
      snapshot.scope.userId !== this.scope.userId ||
      snapshot.scope.workspaceId !== this.scope.workspaceId ||
      snapshot.conversationId !== conversationId
    ) {
      throw new TypeError(
        "Persisted conversation does not match the active scope.",
      );
    }
    conversations.restoreConversationState(snapshot);
    return conversations;
  }

  public saveConversation(
    conversations: ConversationEventStore,
    conversationId: string,
  ): void {
    this.localState.transaction((transaction) => {
      this.saveConversationInTransaction(
        transaction,
        conversations,
        conversationId,
      );
    });
  }

  /**
   * Adds chats brought in from elsewhere, with their own names and dates. The
   * chat list is written once however many there are: saving them one at a time
   * rewrites the whole list for each. Returns how many were new.
   */
  public addImportedConversations(
    imported: readonly {
      readonly conversationId: string;
      readonly messages: readonly {
        readonly message: Parameters<ConversationEventStore["addMessage"]>[2];
        readonly sentAt: string;
      }[];
      readonly title: string;
      readonly updatedAt: string;
    }[],
  ): number {
    const known = new Set(
      this.#allWorkspaceConversationSummaries().map(
        (entry) => entry.conversationId,
      ),
    );
    const fresh = imported.filter(({ conversationId, updatedAt }) => {
      assertIdentifier(conversationId, "conversationId");
      if (!Number.isFinite(Date.parse(updatedAt))) {
        throw new TypeError("An imported conversation needs a valid date.");
      }
      if (known.has(conversationId)) return false;
      known.add(conversationId);
      return true;
    });
    if (fresh.length === 0) return 0;
    for (const { conversationId } of fresh) {
      if (this.#isConversationDeleted(conversationId)) {
        throw new TypeError("Deleted conversation cannot be changed.");
      }
      this.bindConversationOrigin(conversationId);
    }
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const added: FounderConversationSummary[] = [];
      for (const entry of fresh) {
        let sentAt = entry.updatedAt;
        const conversations = new ConversationEventStore({
          now: () => new Date(sentAt),
        });
        for (const one of entry.messages) {
          sentAt = one.sentAt;
          conversations.addMessage(
            this.scope,
            entry.conversationId,
            one.message,
          );
        }
        this.#appendInTransaction(
          transaction,
          CONVERSATION_TABLE,
          entry.conversationId,
          conversations.exportConversationState(
            this.scope,
            entry.conversationId,
          ),
        );
        const title = entry.title
          .replace(/\p{Cc}+/gu, " ")
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 140);
        added.push({
          conversationId: entry.conversationId,
          customTitle: true,
          pinned: false,
          ...(this.projectId ? { projectId: this.projectId } : {}),
          title: title || "Untitled chat",
          updatedAt: entry.updatedAt,
        });
      }
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [...index, ...added].sort(compareConversationSummaries),
      );
    });
    return fresh.length;
  }

  /** True once a chat has been deleted; its identifier is never used again. */
  public wasConversationDeleted(conversationId: string): boolean {
    assertIdentifier(conversationId, "conversationId");
    return this.#isConversationDeleted(conversationId);
  }

  /** Saves a conversation checkpoint inside an owning repository transaction. */
  public saveConversationInTransaction(
    transaction: LocalStateTransaction,
    conversations: ConversationEventStore,
    conversationId: string,
  ): void {
    assertIdentifier(conversationId, "conversationId");
    if (this.#isConversationDeleted(conversationId)) {
      throw new TypeError("Deleted conversation cannot be changed.");
    }
    const candidate = conversations.exportConversationState(
      this.scope,
      conversationId,
    );
    const current = transaction.latestHistory<ConversationStateSnapshot>(
      CONVERSATION_TABLE,
      this.scope,
      conversationId,
    )?.payload;
    assertConversationTailIsCurrent(current, candidate);
    this.#appendInTransaction(
      transaction,
      CONVERSATION_TABLE,
      conversationId,
      candidate,
    );
    const index =
      transaction.latestHistory<readonly FounderConversationSummary[]>(
        CONVERSATION_INDEX_TABLE,
        this.scope,
        CONVERSATION_INDEX_RESOURCE,
      )?.payload ?? [];
    const updatedAt = new Date().toISOString();
    const previous = index.find(
      (entry) => entry.conversationId === conversationId,
    );
    const firstUserMessage = conversations
      .project(this.scope, conversationId)
      .find((entry) => entry.message.role === "user")?.message.content;
    const next = [
      ...index.filter((entry) => entry.conversationId !== conversationId),
      {
        ...(previous?.archived === true ? { archived: true } : {}),
        conversationId,
        ...(previous?.customTitle === true ? { customTitle: true } : {}),
        ...(previous?.metadataUpdatedAt
          ? { metadataUpdatedAt: previous.metadataUpdatedAt }
          : {}),
        pinned: previous?.pinned === true,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        title:
          previous?.customTitle === true &&
          typeof previous.title === "string" &&
          previous.title.trim().length > 0
            ? previous.title.trim().slice(0, 140)
            : previous?.namedFrom === "message" && previous.title.trim()
              ? previous.title
              : chatName(
                  firstUserMessage,
                  index
                    .filter((entry) => entry.conversationId !== conversationId)
                    .map((entry) => entry.title),
                ),
        // The name stays as it is once the chat has a message to name it.
        ...(firstUserMessage?.trim() ? { namedFrom: "message" as const } : {}),
        updatedAt,
      },
    ].sort(compareConversationSummaries);
    this.#appendInTransaction(
      transaction,
      CONVERSATION_INDEX_TABLE,
      CONVERSATION_INDEX_RESOURCE,
      next,
    );
  }

  /**
   * Records user events whose classification was assigned by the fixed
   * trusted-main path. The receipt is stored atomically with the conversation
   * snapshot so a failed or stale writer cannot create a false exemption from
   * the legacy-history repair.
   */
  public saveConversationWithClassificationAttestations(
    conversations: ConversationEventStore,
    conversationId: string,
    eventIds: readonly string[],
  ): void {
    assertIdentifier(conversationId, "conversationId");
    const additions = eventIds.map((eventId) => {
      assertIdentifier(eventId, "conversation eventId");
      return eventId;
    });
    this.localState.transaction((transaction) => {
      this.saveConversationWithClassificationAttestationsInTransaction(
        transaction,
        conversations,
        conversationId,
        additions,
      );
    });
  }

  public saveConversationWithClassificationAttestationsInTransaction(
    transaction: LocalStateTransaction,
    conversations: ConversationEventStore,
    conversationId: string,
    eventIds: readonly string[],
  ): void {
    assertIdentifier(conversationId, "conversationId");
    const additions = eventIds.map((eventId) => {
      assertIdentifier(eventId, "conversation eventId");
      return eventId;
    });
    this.saveConversationInTransaction(
      transaction,
      conversations,
      conversationId,
    );
    const previous =
      transaction.latestHistory<readonly string[]>(
        CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE,
        this.scope,
        conversationId,
      )?.payload ?? [];
    this.#appendInTransaction(
      transaction,
      CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE,
      conversationId,
      [...new Set([...previous, ...additions])].sort(),
    );
  }

  public loadConversationClassificationAttestations(
    conversationId: string,
  ): readonly string[] {
    assertIdentifier(conversationId, "conversationId");
    return [
      ...(this.#latest<readonly string[]>(
        CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE,
        conversationId,
      ) ?? []),
    ];
  }

  public loadChatRun(runId: string): ChatRunRecordV1 | undefined {
    assertIdentifier(runId, "runId");
    return this.#latestChatRun(this.localState, runId);
  }

  public loadChatRunInTransaction(
    transaction: LocalStateTransaction,
    runId: string,
  ): ChatRunRecordV1 | undefined {
    assertIdentifier(runId, "runId");
    return this.#latestChatRun(transaction, runId);
  }

  /**
   * The newest record of a run, with its chain checked. A run is saved several
   * times a second while a model thinks, so only records added since the last
   * check are read; anything unexpected falls back to checking the whole chain.
   */
  #latestChatRun(
    reader: Pick<LocalStateTransaction, "latestHistory" | "list">,
    runId: string,
  ): ChatRunRecordV1 | undefined {
    const newest = reader.latestHistory<ChatRunRecordV1>(
      CHAT_RUN_TABLE,
      this.scope,
      runId,
    )?.payload;
    const verified = this.#verifiedChatRuns.get(runId);
    let current: ChatRunRecordV1 | undefined;
    if (newest && verified && newest.recordHash === verified.recordHash) {
      assertChatRunIntegrity(this.scope, runId, newest);
      current = newest;
    } else if (
      newest &&
      verified &&
      newest.previousRecordHash === verified.recordHash
    ) {
      assertChatRunIntegrity(this.scope, runId, newest);
      assertChatRunAppend(verified, newest);
      current = newest;
    } else {
      current = latestValidChatRun(
        this.scope,
        runId,
        reader
          .list<ChatRunRecordV1>(CHAT_RUN_TABLE, this.scope, runId)
          .map((row) => row.payload),
      );
    }
    this.#verifiedChatRuns.delete(runId);
    if (current) {
      this.#verifiedChatRuns.set(runId, current);
      if (this.#verifiedChatRuns.size > MAX_VERIFIED_CHAT_RUNS) {
        const oldest = this.#verifiedChatRuns.keys().next().value;
        if (oldest !== undefined) this.#verifiedChatRuns.delete(oldest);
      }
    }
    return current;
  }

  public listChatRuns(conversationId: string): readonly ChatRunRecordV1[] {
    assertIdentifier(conversationId, "conversationId");
    const runIds =
      this.#latest<readonly string[]>(CHAT_RUN_INDEX_TABLE, conversationId) ??
      [];
    return runIds.map((runId) => {
      const run = this.loadChatRun(runId);
      if (!run || run.conversationId !== conversationId) {
        throw new TypeError("Chat run index is inconsistent.");
      }
      return run;
    });
  }

  /** Main-owned startup recovery must not inherit the bounded UI list limit. */
  public listActiveChatRuns(): readonly ChatRunRecordV1[] {
    return this.#allConversationSummaries()
      .flatMap((conversation) => this.listChatRuns(conversation.conversationId))
      .filter((run) => run.status === "active");
  }

  public appendChatRunInTransaction(
    transaction: LocalStateTransaction,
    candidate: ChatRunRecordWriteV1,
  ): ChatRunRecordV1 {
    const record: ChatRunRecordV1 = {
      ...candidate,
      recordHash: createHash("sha256")
        .update(stableJson(candidate), "utf8")
        .digest("hex"),
    };
    assertChatRunRecordV1(record);
    assertScopeEquals(this.scope, record.scope, "Chat run");
    assertChatRunConversationAnchor(transaction, this.scope, record);
    const current = this.#latestChatRun(transaction, record.runId);
    if (current?.revision === record.revision) {
      if (current.recordHash !== record.recordHash) {
        throw new TypeError("Chat run revision conflicts with durable state.");
      }
      return current;
    }
    assertChatRunAppend(current, record);
    transaction.write({
      idempotencyKey: `revision-${record.revision}`,
      payload: record,
      resourceId: record.runId,
      scope: this.scope,
      sequence: record.revision,
      table: CHAT_RUN_TABLE,
    });
    if (!current) {
      const rows = transaction.latestHistory<readonly string[]>(
        CHAT_RUN_INDEX_TABLE,
        this.scope,
        record.conversationId,
      );
      const indexed = rows?.payload ?? [];
      if (!indexed.includes(record.runId)) {
        transaction.write({
          payload: [...indexed, record.runId],
          resourceId: record.conversationId,
          scope: this.scope,
          sequence: (rows?.sequence ?? 0) + 1,
          table: CHAT_RUN_INDEX_TABLE,
        });
      }
    }
    return record;
  }

  public loadCompanionChatReceipt(
    id: string,
  ): CompanionChatReceiptV1 | undefined {
    return this.localState.readCurrent<CompanionChatReceiptV1>(
      COMPANION_CHAT_RECEIPT_TABLE,
      this.scope,
      id,
    )?.payload;
  }

  public saveCompanionChatReceiptInTransaction(
    transaction: LocalStateTransaction,
    key: CompanionChatReceiptKeyV1,
    run: ChatRunRecordV1,
  ): void {
    if (
      transaction.readCurrent(COMPANION_CHAT_RECEIPT_TABLE, this.scope, key.id)
    ) {
      throw new TypeError(
        "This message identifier already has a durable receipt.",
      );
    }
    transaction.replaceCurrent({
      table: COMPANION_CHAT_RECEIPT_TABLE,
      scope: this.scope,
      resourceId: key.id,
      payload: {
        requestDigest: key.requestDigest,
        runId: run.runId,
        conversationId: run.conversationId,
      } satisfies CompanionChatReceiptV1,
    });
  }

  /** Every conversation in this project (or across all projects when requested), for main-owned indexing. */
  public listConversationIds(options?: {
    readonly crossProject?: boolean;
  }): readonly string[] {
    if (options?.crossProject === true) {
      return this.#allWorkspaceConversationSummaries().map(
        (summary) => summary.conversationId,
      );
    }
    return this.#allConversationSummaries().map(
      (summary) => summary.conversationId,
    );
  }

  public listConversations(
    limit: number | "all" = 30,
  ): readonly FounderConversationSummary[] {
    if (limit === "all") return this.#allConversationSummaries();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("Conversation list limit must be between 1 and 100.");
    }
    return this.#allConversationSummaries().slice(0, limit);
  }

  /** One chat of this project, however old it is. */
  public findConversation(
    conversationId: string,
  ): FounderConversationSummary | undefined {
    assertIdentifier(conversationId, "conversationId");
    return this.#allConversationSummaries().find(
      (entry) => entry.conversationId === conversationId,
    );
  }

  /**
   * Every chat in every project: a cut-off here would put the older ones out of
   * the owner's reach. Metadata only; opening one still requires its project scope.
   */
  public listSidebarConversations(): readonly FounderConversationSummary[] {
    return this.#allWorkspaceConversationSummaries();
  }

  public loadConversationFolder(
    conversationId: string,
  ): string | null | undefined {
    assertIdentifier(conversationId, "conversationId");
    return this.#loadContextMetadata<{ workspaceId: string | null }>(
      `chat-folder-${createHash("sha256").update(conversationId).digest("hex")}`,
    )?.workspaceId;
  }

  public saveConversationFolder(
    conversationId: string,
    workspaceId: string | null,
  ): void {
    assertIdentifier(conversationId, "conversationId");
    if (workspaceId !== null) assertIdentifier(workspaceId, "workspaceId");
    this.#saveContextMetadata(
      `chat-folder-${createHash("sha256").update(conversationId).digest("hex")}`,
      { workspaceId },
    );
  }

  /**
   * Durable, monotonic taint flag indicating this conversation has accessed
   * Google Workspace (Gmail, Calendar, or Drive) data and must remain isolated
   * to verified non-training/ZDR/local models only. Never downgrades.
   */
  public isConversationGoogleWorkspaceIsolated(
    conversationId: string,
  ): boolean {
    assertIdentifier(conversationId, "conversationId");
    return (
      this.#loadContextMetadata<{ isolated: true; markedAt: string }>(
        `google-workspace-isolated-${createHash("sha256").update(conversationId).digest("hex")}`,
      )?.isolated === true
    );
  }

  public markConversationGoogleWorkspaceIsolated(conversationId: string): void {
    assertIdentifier(conversationId, "conversationId");
    if (this.isConversationGoogleWorkspaceIsolated(conversationId)) return;
    this.#saveContextMetadata(
      `google-workspace-isolated-${createHash("sha256").update(conversationId).digest("hex")}`,
      { isolated: true, markedAt: new Date().toISOString() },
    );
  }

  #allWorkspaceConversationSummaries(): readonly FounderConversationSummary[] {
    const entries =
      this.#latest<readonly FounderConversationSummary[]>(
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
      ) ?? [];
    return entries
      .filter(
        (entry) =>
          typeof entry.conversationId === "string" &&
          /^[-A-Za-z0-9_]{1,128}$/.test(entry.conversationId) &&
          typeof entry.updatedAt === "string" &&
          Number.isFinite(Date.parse(entry.updatedAt)),
      )
      .map((entry) => ({
        ...(entry.archived === true ? { archived: true } : {}),
        conversationId: entry.conversationId,
        ...(entry.customTitle === true ? { customTitle: true } : {}),
        ...(typeof entry.metadataUpdatedAt === "string" &&
        Number.isFinite(Date.parse(entry.metadataUpdatedAt))
          ? { metadataUpdatedAt: entry.metadataUpdatedAt }
          : {}),
        pinned: entry.pinned === true,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        title:
          typeof entry.title === "string" && entry.title.trim()
            ? entry.title.trim().slice(0, 140)
            : "Untitled chat",
        updatedAt: entry.updatedAt,
      }))
      .sort(compareConversationSummaries);
  }

  #allConversationSummaries(): readonly FounderConversationSummary[] {
    return this.#allWorkspaceConversationSummaries().filter(
      (entry) => entry.projectId === this.projectId,
    );
  }

  /** Main-only reservation used before binding a native chat attachment. */
  public reserveConversation(
    conversationId: string,
  ): FounderConversationSummary {
    assertIdentifier(conversationId, "conversationId");
    if (this.#isConversationDeleted(conversationId))
      throw new TypeError("Deleted conversation cannot be reserved.");
    this.bindConversationOrigin(conversationId);
    let result: FounderConversationSummary | undefined;
    this.localState.transaction((transaction) => {
      const snapshots = transaction.latestHistory<
        readonly FounderConversationSummary[]
      >(CONVERSATION_INDEX_TABLE, this.scope, CONVERSATION_INDEX_RESOURCE);
      const index = snapshots?.payload ?? [];
      const existing = index.find(
        (entry) => entry.conversationId === conversationId,
      );
      if (existing) {
        result = existing;
        return;
      }
      result = {
        conversationId,
        pinned: false,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        title: "New chat",
        updatedAt: new Date().toISOString(),
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [...index, result].sort(compareConversationSummaries),
      );
    });
    if (!result) throw new TypeError("Conversation reservation failed.");
    return result;
  }

  public bindConversationOrigin(conversationId: string): void {
    assertIdentifier(conversationId, "conversationId");
    if (!this.principalState) return;
    const resource = conversationOriginResource(conversationId);
    const existing = this.principalState.load<{
      readonly conversationId: string;
      readonly deleted?: boolean;
      readonly projectId?: string;
      readonly workspaceId: string;
    }>(resource);
    if (existing) {
      if (
        existing.deleted === true ||
        existing.conversationId !== conversationId ||
        existing.workspaceId !== this.scope.workspaceId ||
        existing.projectId !== this.projectId
      ) {
        throw new TypeError("Conversation belongs to a different workspace.");
      }
      return;
    }
    this.principalState.save(resource, {
      conversationId,
      ...(this.projectId ? { projectId: this.projectId } : {}),
      workspaceId: this.scope.workspaceId,
    });
  }

  public assertConversationContinuation(conversationId: string): void {
    assertIdentifier(conversationId, "conversationId");
    if (this.principalState) {
      const existing = this.principalState.load<{
        readonly conversationId: string;
        readonly deleted?: boolean;
        readonly projectId?: string;
        readonly workspaceId: string;
      }>(conversationOriginResource(conversationId));
      if (!existing) throw new TypeError("Conversation origin is unavailable.");
      if (
        existing.deleted === true ||
        existing.conversationId !== conversationId ||
        existing.workspaceId !== this.scope.workspaceId ||
        existing.projectId !== this.projectId
      ) {
        throw new TypeError("Conversation belongs to a different workspace.");
      }
    }
    const listed = this.#allConversationSummaries().some(
      (conversation) => conversation.conversationId === conversationId,
    );
    if (!listed) throw new TypeError("Conversation is unavailable.");
  }

  /**
   * Resolves the owning project ID (`null` for workspace root) for a
   * non-deleted conversation within the same workspace scope so follow-up turns
   * keep targeting the conversation's original project even if the sidebar
   * selection moved elsewhere. Rejects deleted or cross-workspace IDs.
   */
  public resolveConversationOriginProjectId(
    conversationId: string,
  ): string | null {
    assertIdentifier(conversationId, "conversationId");
    if (!this.principalState) {
      const summary = this.#allWorkspaceConversationSummaries().find(
        (entry) => entry.conversationId === conversationId,
      );
      if (summary) return summary.projectId ?? null;
      return this.projectId ?? null;
    }
    const existing = this.principalState.load<{
      readonly conversationId: string;
      readonly deleted?: boolean;
      readonly projectId?: string;
      readonly workspaceId: string;
    }>(conversationOriginResource(conversationId));
    if (!existing) throw new TypeError("Conversation origin is unavailable.");
    if (
      existing.deleted === true ||
      existing.conversationId !== conversationId ||
      existing.workspaceId !== this.scope.workspaceId
    ) {
      throw new TypeError("Conversation belongs to a different workspace.");
    }
    return existing.projectId ?? null;
  }

  public deleteConversation(
    conversationId: string,
    deletedAtIso?: string,
  ): FounderConversationTombstone {
    assertIdentifier(conversationId, "conversationId");
    const effectiveDeletedAt =
      typeof deletedAtIso === "string" &&
      Number.isFinite(Date.parse(deletedAtIso))
        ? deletedAtIso
        : new Date().toISOString();
    let tombstone: FounderConversationTombstone | undefined;
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      if (
        !index.some(
          (entry) =>
            entry.conversationId === conversationId &&
            entry.projectId === this.projectId,
        )
      ) {
        throw new TypeError("Conversation is unavailable.");
      }
      tombstone = {
        conversationId,
        deletedAt: effectiveDeletedAt,
        reason: "user_deleted",
        workspaceId: this.scope.workspaceId,
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_LIFECYCLE_TABLE,
        conversationId,
        tombstone,
      );
      const deletions =
        transaction.latestHistory<readonly FounderDeletedConversationEntry[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_DELETIONS_RESOURCE,
        )?.payload ?? [];
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_DELETIONS_RESOURCE,
        [
          ...deletions.filter((d) => d.conversationId !== conversationId),
          {
            conversationId,
            deletedAt: tombstone.deletedAt,
            ...(this.projectId ? { projectId: this.projectId } : {}),
          },
        ],
      );
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        index.filter((entry) => entry.conversationId !== conversationId),
      );
    });
    if (!tombstone) throw new TypeError("Conversation is unavailable.");
    if (this.principalState) {
      this.principalState.save(conversationOriginResource(conversationId), {
        conversationId,
        deleted: true,
        deletedAt: tombstone.deletedAt,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        workspaceId: this.scope.workspaceId,
      });
    }
    return tombstone;
  }

  public isConversationDeleted(conversationId: string): boolean {
    assertIdentifier(conversationId, "conversationId");
    return this.#isConversationDeleted(conversationId);
  }

  public listDeletedConversations(): readonly FounderDeletedConversationEntry[] {
    return (
      this.#latest<readonly FounderDeletedConversationEntry[]>(
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_DELETIONS_RESOURCE,
      ) ?? []
    ).filter((entry) => entry.projectId === this.projectId);
  }

  /**
   * Un-tombstones a previously deleted conversation so an explicit backup
   * restore can bring it back without failing with "Conversation was deleted".
   */
  public restoreDeletedConversation(conversationId: string): void {
    assertIdentifier(conversationId, "conversationId");
    const nowIso = new Date().toISOString();
    this.localState.transaction((transaction) => {
      const tombstone = transaction.latestHistory<FounderConversationTombstone>(
        CONVERSATION_LIFECYCLE_TABLE,
        this.scope,
        conversationId,
      )?.payload;
      if (tombstone?.reason === "user_deleted") {
        this.#appendInTransaction(
          transaction,
          CONVERSATION_LIFECYCLE_TABLE,
          conversationId,
          {
            conversationId,
            deletedAt: nowIso,
            reason: "user_restored",
            workspaceId: this.scope.workspaceId,
          } satisfies FounderConversationTombstone,
        );
      }
      const deletions =
        transaction.latestHistory<readonly FounderDeletedConversationEntry[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_DELETIONS_RESOURCE,
        )?.payload ?? [];
      if (deletions.some((d) => d.conversationId === conversationId)) {
        this.#appendInTransaction(
          transaction,
          CONVERSATION_INDEX_TABLE,
          CONVERSATION_DELETIONS_RESOURCE,
          deletions.filter((d) => d.conversationId !== conversationId),
        );
      }
    });
    if (this.principalState) {
      this.principalState.save(conversationOriginResource(conversationId), {
        conversationId,
        deleted: false,
        ...(this.projectId ? { projectId: this.projectId } : {}),
        workspaceId: this.scope.workspaceId,
      });
    }
  }

  /**
   * Atomically replaces a conversation's checkpoint during deterministic sync
   * conflict convergence (called ONLY after the displaced local branch has been
   * preserved as a separate sync copy).
   */
  public replaceConversationForSyncConflict(
    conversationId: string,
    conversations: ConversationEventStore,
    classificationAttestationEventIds: readonly string[] = [],
  ): void {
    assertIdentifier(conversationId, "conversationId");
    if (this.#isConversationDeleted(conversationId)) {
      throw new TypeError("Deleted conversation cannot be changed.");
    }
    const candidate = conversations.exportConversationState(
      this.scope,
      conversationId,
    );
    this.localState.transaction((transaction) => {
      this.#appendInTransaction(
        transaction,
        CONVERSATION_TABLE,
        conversationId,
        candidate,
      );
      if (classificationAttestationEventIds.length > 0) {
        const previous =
          transaction.latestHistory<readonly string[]>(
            CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE,
            this.scope,
            conversationId,
          )?.payload ?? [];
        this.#appendInTransaction(
          transaction,
          CONVERSATION_CLASSIFICATION_ATTESTATION_TABLE,
          conversationId,
          [
            ...new Set([...previous, ...classificationAttestationEventIds]),
          ].sort(),
        );
      }
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const previous = index.find(
        (entry) => entry.conversationId === conversationId,
      );
      const updatedAt = new Date().toISOString();
      const firstUserMessage = conversations
        .project(this.scope, conversationId)
        .find((entry) => entry.message.role === "user")?.message.content;
      const next = [
        ...index.filter((entry) => entry.conversationId !== conversationId),
        {
          ...(previous?.archived === true ? { archived: true } : {}),
          conversationId,
          ...(previous?.customTitle === true ? { customTitle: true } : {}),
          ...(previous?.metadataUpdatedAt
            ? { metadataUpdatedAt: previous.metadataUpdatedAt }
            : {}),
          pinned: previous?.pinned === true,
          ...(this.projectId ? { projectId: this.projectId } : {}),
          title:
            previous?.title && previous.title.trim()
              ? previous.title.trim().slice(0, 140)
              : chatName(
                  firstUserMessage,
                  index
                    .filter((entry) => entry.conversationId !== conversationId)
                    .map((entry) => entry.title),
                ),
          ...(firstUserMessage?.trim()
            ? { namedFrom: "message" as const }
            : {}),
          updatedAt,
        },
      ].sort(compareConversationSummaries);
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        next,
      );
    });
  }

  /**
   * Applies synced title/pinned/archived metadata while preserving the exact
   * remote `metadataUpdatedAt` timestamp so neither computer reverts the change.
   */
  public setConversationMetadataForSync(
    conversationId: string,
    patch: {
      readonly archived: boolean;
      readonly metadataUpdatedAt: string;
      readonly pinned: boolean;
      readonly title: string;
    },
  ): FounderConversationSummary {
    assertIdentifier(conversationId, "conversationId");
    let result: FounderConversationSummary | undefined;
    const cleanedTitle = patch.title
      .replace(/\p{Cc}+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 140);
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const existing = index.find(
        (entry) =>
          entry.conversationId === conversationId &&
          entry.projectId === this.projectId,
      );
      if (!existing) throw new TypeError("Conversation is unavailable.");
      result = {
        ...(patch.archived ? { archived: true } : {}),
        conversationId,
        ...(cleanedTitle
          ? { customTitle: true }
          : existing.customTitle
            ? { customTitle: true }
            : {}),
        metadataUpdatedAt: patch.metadataUpdatedAt,
        pinned: patch.archived ? false : patch.pinned,
        ...(existing.projectId ? { projectId: existing.projectId } : {}),
        title: cleanedTitle || existing.title || "Untitled chat",
        updatedAt: existing.updatedAt,
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [
          ...index.filter((entry) => entry.conversationId !== conversationId),
          result,
        ].sort(compareConversationSummaries),
      );
    });
    if (!result) throw new TypeError("Conversation is unavailable.");
    return result;
  }

  public migrateConversationOrigins(): void {
    for (const conversation of this.#allConversationSummaries()) {
      this.bindConversationOrigin(conversation.conversationId);
    }
  }

  public setConversationPinned(
    conversationId: string,
    pinned: boolean,
  ): FounderConversationSummary {
    assertIdentifier(conversationId, "conversationId");
    if (typeof pinned !== "boolean") {
      throw new TypeError("Conversation pinned state must be boolean.");
    }
    let result: FounderConversationSummary | undefined;
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const existing = index.find(
        (entry) =>
          entry.conversationId === conversationId &&
          entry.projectId === this.projectId,
      );
      if (!existing) throw new TypeError("Conversation is unavailable.");
      const prevMetaMs = Date.parse(
        existing.metadataUpdatedAt ?? existing.updatedAt,
      );
      const nowMs = Date.now();
      const nextMetaIso = new Date(
        Number.isFinite(prevMetaMs) && prevMetaMs >= nowMs
          ? prevMetaMs + 1
          : nowMs,
      ).toISOString();
      result = {
        ...(existing.archived === true ? { archived: true } : {}),
        conversationId,
        ...(existing.customTitle === true ? { customTitle: true } : {}),
        metadataUpdatedAt: nextMetaIso,
        pinned,
        ...(existing.projectId ? { projectId: existing.projectId } : {}),
        title:
          typeof existing.title === "string" && existing.title.trim()
            ? existing.title.trim().slice(0, 140)
            : "Untitled chat",
        updatedAt: existing.updatedAt,
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [
          ...index.filter((entry) => entry.conversationId !== conversationId),
          result,
        ].sort(compareConversationSummaries),
      );
    });
    if (!result) throw new TypeError("Conversation is unavailable.");
    return result;
  }

  public renameConversation(
    conversationId: string,
    title: string,
  ): FounderConversationSummary {
    assertIdentifier(conversationId, "conversationId");
    if (typeof title !== "string") {
      throw new TypeError("Conversation title must be text.");
    }
    const cleaned = title
      .replace(/\p{Cc}+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned.length === 0 || cleaned.length > 140) {
      throw new TypeError(
        "Conversation title must be between 1 and 140 characters.",
      );
    }
    let result: FounderConversationSummary | undefined;
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const existing = index.find(
        (entry) =>
          entry.conversationId === conversationId &&
          entry.projectId === this.projectId,
      );
      if (!existing) throw new TypeError("Conversation is unavailable.");
      const prevMetaMs = Date.parse(
        existing.metadataUpdatedAt ?? existing.updatedAt,
      );
      const nowMs = Date.now();
      const nextMetaIso = new Date(
        Number.isFinite(prevMetaMs) && prevMetaMs >= nowMs
          ? prevMetaMs + 1
          : nowMs,
      ).toISOString();
      result = {
        ...(existing.archived === true ? { archived: true } : {}),
        conversationId,
        customTitle: true,
        metadataUpdatedAt: nextMetaIso,
        pinned: existing.pinned === true,
        ...(existing.projectId ? { projectId: existing.projectId } : {}),
        title: cleaned,
        updatedAt: existing.updatedAt,
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [
          ...index.filter((entry) => entry.conversationId !== conversationId),
          result,
        ].sort(compareConversationSummaries),
      );
    });
    if (!result) throw new TypeError("Conversation is unavailable.");
    return result;
  }

  public setConversationArchived(
    conversationId: string,
    archived: boolean,
  ): FounderConversationSummary {
    assertIdentifier(conversationId, "conversationId");
    if (typeof archived !== "boolean") {
      throw new TypeError("Conversation archived state must be boolean.");
    }
    let result: FounderConversationSummary | undefined;
    this.localState.transaction((transaction) => {
      const index =
        transaction.latestHistory<readonly FounderConversationSummary[]>(
          CONVERSATION_INDEX_TABLE,
          this.scope,
          CONVERSATION_INDEX_RESOURCE,
        )?.payload ?? [];
      const existing = index.find(
        (entry) =>
          entry.conversationId === conversationId &&
          entry.projectId === this.projectId,
      );
      if (!existing) throw new TypeError("Conversation is unavailable.");
      const prevMetaMs = Date.parse(
        existing.metadataUpdatedAt ?? existing.updatedAt,
      );
      const nowMs = Date.now();
      const nextMetaIso = new Date(
        Number.isFinite(prevMetaMs) && prevMetaMs >= nowMs
          ? prevMetaMs + 1
          : nowMs,
      ).toISOString();
      result = {
        ...(archived ? { archived: true } : {}),
        conversationId,
        ...(existing.customTitle === true ? { customTitle: true } : {}),
        metadataUpdatedAt: nextMetaIso,
        pinned: archived ? false : existing.pinned === true,
        ...(existing.projectId ? { projectId: existing.projectId } : {}),
        title:
          typeof existing.title === "string" && existing.title.trim()
            ? existing.title.trim().slice(0, 140)
            : "Untitled chat",
        updatedAt: existing.updatedAt,
      };
      this.#appendInTransaction(
        transaction,
        CONVERSATION_INDEX_TABLE,
        CONVERSATION_INDEX_RESOURCE,
        [
          ...index.filter((entry) => entry.conversationId !== conversationId),
          result,
        ].sort(compareConversationSummaries),
      );
    });
    if (!result) throw new TypeError("Conversation is unavailable.");
    return result;
  }

  public loadContextMetadata(): FounderContextMetadata | undefined {
    return this.#latest<FounderContextMetadata>(
      CONTEXT_METADATA_TABLE,
      "metadata",
    );
  }

  public saveContextMetadata(metadata: FounderContextMetadata): void {
    this.#append(CONTEXT_METADATA_TABLE, "metadata", metadata);
  }

  public loadAppearancePreference(): FounderAppearancePreference {
    let preference: unknown;
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly appearance: unknown;
        }>("appearance");
        if (result.status === "present") {
          preference = result.value?.appearance;
        } else if (result.status === "absent") {
          preference = this.#latest<{ readonly appearance: unknown }>(
            PREFERENCES_TABLE,
            "appearance",
          )?.appearance;
        }
      } else {
        preference = this.principalState.load<{ readonly appearance: unknown }>(
          "appearance",
        )?.appearance;
      }
    } else {
      preference = this.#latest<{ readonly appearance: unknown }>(
        PREFERENCES_TABLE,
        "appearance",
      )?.appearance;
    }
    return preference === "dark" ||
      preference === "light" ||
      preference === "system"
      ? preference
      : "light";
  }

  public saveAppearancePreference(
    appearance: FounderAppearancePreference,
  ): void {
    if (
      appearance !== "dark" &&
      appearance !== "light" &&
      appearance !== "system"
    ) {
      throw new TypeError("Founder appearance preference is invalid.");
    }
    if (this.principalState) {
      this.principalState.save("appearance", { appearance });
    } else {
      this.#append(PREFERENCES_TABLE, "appearance", { appearance });
    }
  }

  public loadWebResearchPreference(): WebResearchPreference {
    let preference: unknown;
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly preference: unknown;
        }>("web-research");
        if (result.status === "present") {
          preference = result.value?.preference;
        } else if (result.status === "absent") {
          preference = this.#latest<{ readonly preference: unknown }>(
            PREFERENCES_TABLE,
            "web-research",
          )?.preference;
        }
      } else {
        preference = this.principalState.load<{ readonly preference: unknown }>(
          "web-research",
        )?.preference;
      }
    } else {
      preference = this.#latest<{ readonly preference: unknown }>(
        PREFERENCES_TABLE,
        "web-research",
      )?.preference;
    }
    return preference === "ask" || preference === "off"
      ? preference
      : "automatic";
  }

  public saveWebResearchPreference(preference: WebResearchPreference): void {
    if (
      preference !== "ask" &&
      preference !== "automatic" &&
      preference !== "off"
    ) {
      throw new TypeError("Web research preference is invalid.");
    }
    if (this.principalState) {
      this.principalState.save("web-research", { preference });
    } else {
      this.#append(PREFERENCES_TABLE, "web-research", { preference });
    }
  }

  /** Settings overrides for what one chat request may spend. */
  public loadChatLimitsPreference(): FounderChatLimitsPreference | undefined {
    const value = this.#loadSetting<FounderChatLimitsPreference>("chat-limits");
    try {
      if (value) assertChatLimitsPreference(value);
      return value;
    } catch {
      return undefined;
    }
  }

  public saveChatLimitsPreference(value: FounderChatLimitsPreference): void {
    assertChatLimitsPreference(value);
    this.#saveSetting("chat-limits", {
      maxEstimatedCostUsdCents: value.maxEstimatedCostUsdCents,
      ...(value.maxModelRounds !== undefined
        ? { maxModelRounds: value.maxModelRounds }
        : {}),
      maxToolCalls: value.maxToolCalls,
      maxToolCallsPerRound: value.maxToolCallsPerRound,
    });
  }

  /** Owner-controlled bypass permissions preference (off by default). */
  public loadBypassPermissionsPreference(): boolean {
    const value = this.#loadSetting<{ readonly enabled?: unknown }>(
      "bypass-permissions",
    );
    return value?.enabled === true;
  }

  public saveBypassPermissionsPreference(enabled: boolean): void {
    this.#saveSetting("bypass-permissions", { enabled: enabled === true });
  }

  /** Persisted git author identity used for sandbox commits. */
  public loadGitAuthor(): FounderGitAuthorPreference | undefined {
    const value = this.#loadSetting<{
      readonly email?: unknown;
      readonly name?: unknown;
    }>("git-author");
    const name = typeof value?.name === "string" ? value.name.trim() : "";
    const email = typeof value?.email === "string" ? value.email.trim() : "";
    if (
      !name ||
      name.length > 120 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(name) ||
      !email ||
      email.length > 254 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f\s]/u.test(email) ||
      !email.includes("@")
    ) {
      return undefined;
    }
    return { email, name };
  }

  public saveGitAuthor(value: FounderGitAuthorPreference): void {
    const name = typeof value.name === "string" ? value.name.trim() : "";
    const email = typeof value.email === "string" ? value.email.trim() : "";
    if (
      !name ||
      name.length > 120 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/u.test(name)
    ) {
      throw new TypeError("Git author name is invalid.");
    }
    if (
      !email ||
      email.length > 254 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f\s]/u.test(email) ||
      !email.includes("@")
    ) {
      throw new TypeError("Git author email is invalid.");
    }
    this.#saveSetting("git-author", { email, name });
  }

  /** Loopback mobile companion bridge settings. */
  public loadCompanionConfig(): FounderCompanionConfigPreference {
    const value = this.#loadSetting<{
      readonly enabled?: unknown;
      readonly keepAwake?: unknown;
      readonly linkEnabled?: unknown;
      readonly port?: unknown;
      readonly runInTray?: unknown;
      readonly startWithWindows?: unknown;
    }>("companion-config");
    const port =
      typeof value?.port === "number" &&
      Number.isSafeInteger(value.port) &&
      value.port >= 1024 &&
      value.port <= 65_535
        ? value.port
        : 17421;
    return {
      enabled: value?.enabled === true,
      keepAwake: value?.keepAwake === true,
      linkEnabled: value?.linkEnabled === true,
      port,
      runInTray: typeof value?.runInTray === "boolean" ? value.runInTray : true,
      startWithWindows: value?.startWithWindows === true,
    };
  }

  public saveCompanionConfig(
    config: FounderCompanionConfigPreference,
  ): FounderCompanionConfigPreference {
    if (
      typeof config.enabled !== "boolean" ||
      typeof config.keepAwake !== "boolean" ||
      typeof config.linkEnabled !== "boolean" ||
      typeof config.runInTray !== "boolean" ||
      typeof config.startWithWindows !== "boolean" ||
      !Number.isSafeInteger(config.port) ||
      config.port < 1024 ||
      config.port > 65_535
    ) {
      throw new TypeError("Companion configuration is invalid.");
    }
    const saved: FounderCompanionConfigPreference = {
      enabled: config.enabled,
      keepAwake: config.keepAwake,
      linkEnabled: config.linkEnabled,
      port: config.port,
      runInTray: config.runInTray,
      startWithWindows: config.startWithWindows,
    };
    this.#saveSetting("companion-config", saved);
    return saved;
  }

  /**
   * MCP servers the owner added, including their environment variables and
   * headers. This store is encrypted and main-only; the renderer sees names.
   */
  public loadMcpServers(): readonly Record<string, unknown>[] {
    const value = this.#loadSetting<{ readonly servers?: unknown }>(
      "mcp-servers",
    );
    return Array.isArray(value?.servers)
      ? value.servers.filter(
          (server): server is Record<string, unknown> =>
            typeof server === "object" &&
            server !== null &&
            !Array.isArray(server),
        )
      : [];
  }

  public saveMcpServers(servers: readonly Record<string, unknown>[]): void {
    if (servers.length > 20) throw new TypeError("Too many MCP servers.");
    this.#saveSetting("mcp-servers", { servers: [...servers] });
  }

  /**
   * The owner's computer-control settings: whether it is offered at all and
   * whether routine actions in everyday apps run without a card. Only the
   * owner's Settings screen writes these.
   */
  public loadComputerControlSettings(): {
    readonly enabled: boolean;
    readonly autoApproveRoutine: boolean;
  } {
    const value = this.#loadSetting<{
      readonly enabled?: unknown;
      readonly autoApproveRoutine?: unknown;
    }>("computer-control");
    return {
      enabled: value?.enabled !== false,
      autoApproveRoutine: value?.autoApproveRoutine === true,
    };
  }

  public saveComputerControlSettings(settings: {
    readonly enabled: boolean;
    readonly autoApproveRoutine: boolean;
  }): void {
    if (
      typeof settings.enabled !== "boolean" ||
      typeof settings.autoApproveRoutine !== "boolean"
    ) {
      throw new TypeError("Computer control settings are invalid.");
    }
    this.#saveSetting("computer-control", {
      enabled: settings.enabled,
      autoApproveRoutine: settings.autoApproveRoutine,
    });
  }

  /**
   * Details the owner saved for filling in forms. Main-only: the renderer is
   * shown names, and the model is told names; neither gets a value.
   */
  public loadPrivateDetails(): readonly {
    readonly label: string;
    readonly value: string;
  }[] {
    const saved = this.#loadSetting<{ readonly details?: unknown }>(
      "private-details",
    )?.details;
    return Array.isArray(saved)
      ? saved.filter(
          (entry): entry is { label: string; value: string } =>
            typeof entry?.label === "string" &&
            typeof entry?.value === "string",
        )
      : [];
  }

  public savePrivateDetails(
    details: readonly { readonly label: string; readonly value: string }[],
  ): void {
    this.#saveSetting("private-details", {
      details: details.map(({ label, value }) => ({ label, value })),
    });
  }

  /** Which browser web tasks use. Only the owner's Settings screen writes it. */
  public loadBrowserPlace(): "chrome" | "pane" | "window" {
    const place = this.#loadSetting<{ readonly place?: unknown }>(
      "browser-control",
    )?.place;
    return place === "chrome" || place === "window" ? place : "pane";
  }

  public saveBrowserPlace(place: "chrome" | "pane" | "window"): void {
    if (place !== "chrome" && place !== "pane" && place !== "window") {
      throw new TypeError("Browser choice is invalid.");
    }
    this.#saveSetting("browser-control", { place });
  }

  /** The coding agent's workspaces; shape checked by the caller. */
  public loadCodeWorkspaces(): readonly Record<string, unknown>[] {
    const value = this.#loadSetting<{ readonly workspaces?: unknown }>(
      "code-workspaces",
    );
    return Array.isArray(value?.workspaces)
      ? (value.workspaces as Record<string, unknown>[])
      : [];
  }

  public saveCodeWorkspaces(
    workspaces: readonly Record<string, unknown>[],
  ): void {
    if (workspaces.length > 30) throw new TypeError("Too many workspaces.");
    this.#saveSetting("code-workspaces", { workspaces: [...workspaces] });
  }

  public loadSelectedCodeWorkspace(): string | undefined {
    const selections = this.#loadSetting<Record<string, string>>(
      "code-workspace-selections",
    );
    const selected = selections?.[this.#codeWorkspaceSelectionKey()];
    return typeof selected === "string" ? selected : undefined;
  }

  public saveSelectedCodeWorkspace(workspaceId: string | undefined): void {
    const selections = {
      ...this.#loadSetting<Record<string, string>>("code-workspace-selections"),
    };
    const key = this.#codeWorkspaceSelectionKey();
    if (workspaceId) selections[key] = workspaceId;
    else delete selections[key];
    this.#saveSetting("code-workspace-selections", selections);
  }

  #codeWorkspaceSelectionKey(): string {
    return this.projectId ? `project-${this.projectId}` : "general";
  }

  /** Per-request usage and daily totals; shape checked by the caller. */
  public loadUsageLog(): Record<string, unknown> | undefined {
    return this.#loadSetting<Record<string, unknown>>("usage-log");
  }

  public saveUsageLog(value: Record<string, unknown>): void {
    this.#saveSetting("usage-log", value);
  }

  /** Lightweight per-model, per-task-kind scorecard; shape checked by the caller. */
  public loadModelScorecard(): Record<string, unknown> | undefined {
    return this.#loadSetting<Record<string, unknown>>("model-scorecard");
  }

  public saveModelScorecard(value: Record<string, unknown>): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("Model scorecard payload must be an object.");
    }
    this.#saveSetting("model-scorecard", value);
  }

  /** Cached external leaderboard and benchmark priors; shape validated by caller. */
  public loadExternalRoutingPriors(): Record<string, unknown> | undefined {
    return this.#loadSetting<Record<string, unknown>>(
      "external-routing-priors",
    );
  }

  public saveExternalRoutingPriors(value: Record<string, unknown>): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("External routing priors payload must be an object.");
    }
    this.#saveSetting("external-routing-priors", value);
  }

  /** Whether automatic model selection blends in cached external priors (defaults true). */
  public loadExternalRoutingPriorsEnabled(): boolean {
    const value = this.#loadSetting<{ readonly enabled?: unknown }>(
      "external-routing-priors-enabled",
    );
    return value?.enabled === false ? false : true;
  }

  public saveExternalRoutingPriorsEnabled(enabled: boolean): void {
    this.#saveSetting("external-routing-priors-enabled", {
      enabled: Boolean(enabled),
    });
  }

  /** Optional monthly spend alert threshold in USD cents, or null when unset. */
  public loadMonthlySpendAlertUsdCents(): number | null {
    const value = this.#loadSetting<{ readonly thresholdUsdCents?: unknown }>(
      "monthly-spend-alert",
    );
    const threshold = value?.thresholdUsdCents;
    return typeof threshold === "number" &&
      Number.isSafeInteger(threshold) &&
      threshold >= 1 &&
      threshold <= MAX_MONTHLY_SPEND_ALERT_USD_CENTS
      ? threshold
      : null;
  }

  public saveMonthlySpendAlertUsdCents(thresholdUsdCents: number | null): void {
    if (
      thresholdUsdCents !== null &&
      (typeof thresholdUsdCents !== "number" ||
        !Number.isSafeInteger(thresholdUsdCents) ||
        thresholdUsdCents < 1 ||
        thresholdUsdCents > MAX_MONTHLY_SPEND_ALERT_USD_CENTS)
    ) {
      throw new TypeError("Monthly spend alert threshold is invalid.");
    }
    this.#saveSetting("monthly-spend-alert", { thresholdUsdCents });
  }

  /**
   * Owner-configurable enforced rolling spend caps in USD cents (`null`
   * disables an individual period). Off (`null`) by default so users rely on
   * their own provider credits unless they opt into a cap in Settings.
   */
  public loadRollingSpendCaps(): RollingSpendCapsV1 {
    const value =
      this.#loadSetting<Record<string, unknown>>("rolling-spend-caps");
    if (!value || typeof value !== "object") {
      return { ...DEFAULT_ROLLING_SPEND_CAPS_V1 };
    }
    return {
      dailyUsdCents: parseRollingSpendCapCents(
        value["dailyUsdCents"],
        DEFAULT_ROLLING_SPEND_CAPS_V1.dailyUsdCents,
      ),
      weeklyUsdCents: parseRollingSpendCapCents(
        value["weeklyUsdCents"],
        DEFAULT_ROLLING_SPEND_CAPS_V1.weeklyUsdCents,
      ),
      monthlyUsdCents: parseRollingSpendCapCents(
        value["monthlyUsdCents"],
        DEFAULT_ROLLING_SPEND_CAPS_V1.monthlyUsdCents,
      ),
    };
  }

  public saveRollingSpendCaps(caps: RollingSpendCapsV1): RollingSpendCapsV1 {
    if (typeof caps !== "object" || caps === null || Array.isArray(caps)) {
      throw new TypeError("Rolling spend caps payload must be an object.");
    }
    const normalised: RollingSpendCapsV1 = {
      dailyUsdCents: assertRollingSpendCapCents(caps.dailyUsdCents, "daily"),
      weeklyUsdCents: assertRollingSpendCapCents(caps.weeklyUsdCents, "weekly"),
      monthlyUsdCents: assertRollingSpendCapCents(
        caps.monthlyUsdCents,
        "monthly",
      ),
    };
    this.#saveSetting("rolling-spend-caps", normalised);
    return normalised;
  }

  /**
   * Loads rich per-run display metadata (tool steps, reasoning trace, route,
   * author) stored alongside a chat run. Returns undefined for older runs
   * recorded before this metadata existed.
   */
  public loadChatRunMetadata(
    runId: string,
  ): PersistedChatRunMetadataV1 | undefined {
    assertIdentifier(runId, "runId");
    const stored = this.localState.readCurrent<unknown>(
      CHAT_RUN_METADATA_TABLE,
      this.scope,
      runId,
    )?.payload;
    if (!stored) return undefined;
    return normalisePersistedChatRunMetadata(stored);
  }

  /**
   * Persists rich per-run display metadata in encrypted local state under
   * `chat.run.metadata.v1`, keeping the hash-chained `chat.run.v1` record
   * contract strictly unchanged and backwards-compatible.
   */
  public saveChatRunMetadata(
    runId: string,
    metadata: PersistedChatRunMetadataV1,
  ): PersistedChatRunMetadataV1 {
    assertIdentifier(runId, "runId");
    const normalised = normalisePersistedChatRunMetadata(metadata) ?? {};
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload: normalised,
        resourceId: runId,
        scope: this.scope,
        table: CHAT_RUN_METADATA_TABLE,
      });
    });
    return normalised;
  }

  /** The owner's preferred model per kind of task; checked by the caller. */
  public loadRouteTable(): Record<string, unknown> {
    const value = this.#loadSetting<Record<string, unknown>>("route-table");
    return value && typeof value === "object" ? value : {};
  }

  public saveRouteTable(table: Record<string, unknown>): void {
    if (JSON.stringify(table).length > 4_000)
      throw new TypeError("The route table is too large.");
    this.#saveSetting("route-table", { ...table });
  }

  /**
   * The owner's explicit Auto routing preset. Falls back to the legacy
   * three-mode setting so existing profiles upgrade without a reset.
   */
  public loadRoutingPreset(): PersistedRoutingPresetV1 {
    const value = this.#loadSetting<{ readonly preset?: unknown }>(
      "routing-preset",
    );
    if (isPersistedRoutingPreset(value?.preset)) return value.preset;
    const legacy = this.#loadSetting<{ readonly mode?: unknown }>(
      "auto-routing-mode",
    );
    return legacy?.mode === "best_quality"
      ? "maximum_quality"
      : legacy?.mode === "lowest_cost"
        ? "cheapest_verified"
        : "balanced";
  }

  public saveRoutingPreset(preset: PersistedRoutingPresetV1): void {
    if (!isPersistedRoutingPreset(preset)) {
      throw new TypeError("Auto routing preset is invalid.");
    }
    const rawPresetRow = this.#loadSetting<{ readonly preset?: unknown }>(
      "routing-preset",
    );
    const rawModeRow = this.#loadSetting<{ readonly mode?: unknown }>(
      "auto-routing-mode",
    );
    const rawPolicy =
      this.#loadSetting<Record<string, unknown>>("routing-policy-v2");
    const currentLegacyPreset = this.loadRoutingPreset();
    const currentPolicy = this.#parseRoutingPolicyV2(
      rawPolicy,
      currentLegacyPreset,
    );
    const nextAutoMode = legacyPresetToAutoRoutingMode(preset);
    const nextV2Preset = legacyPresetToV2Preset(preset);
    const hasDeliberateManualLock =
      currentPolicy.approach === "manual" &&
      currentPolicy.manualSelection !== undefined;
    const nextV2Approach: PersistedRoutingPolicyV2["approach"] =
      hasDeliberateManualLock
        ? "manual"
        : preset === "custom"
          ? "custom"
          : "auto";
    const hadDisagreement =
      rawPolicy !== undefined &&
      rawPolicy !== null &&
      typeof rawPolicy === "object" &&
      !Array.isArray(rawPolicy) &&
      (currentPolicy.preset !== legacyPresetToV2Preset(currentLegacyPreset) ||
        (currentPolicy.preset !== nextV2Preset &&
          rawPresetRow !== undefined &&
          currentLegacyPreset === preset));
    const rawLegacyMode:
      "balanced" | "best_quality" | "lowest_cost" | undefined =
      rawModeRow?.mode === "balanced" ||
      rawModeRow?.mode === "best_quality" ||
      rawModeRow?.mode === "lowest_cost"
        ? rawModeRow.mode
        : undefined;
    const snapshot: PersistedRoutingPolicyMigrationSnapshotV1 | undefined =
      hadDisagreement
        ? {
            capturedAt: new Date().toISOString(),
            ...(rawLegacyMode ? { legacyAutoRoutingMode: rawLegacyMode } : {}),
            ...(isPersistedRoutingPreset(rawPresetRow?.preset)
              ? { legacyPreset: rawPresetRow.preset }
              : {}),
            reason: "preset_reconciled",
            v2Approach: currentPolicy.approach,
            v2Preset: currentPolicy.preset,
          }
        : currentPolicy.migrationSnapshot;
    const nextPolicy: PersistedRoutingPolicyV2 = {
      ...currentPolicy,
      approach: nextV2Approach,
      ...(snapshot ? { migrationSnapshot: snapshot } : {}),
      preset: nextV2Preset,
    };
    if (JSON.stringify(nextPolicy).length > 120_000) {
      throw new TypeError("Routing policy configuration is too large.");
    }
    this.localState.transaction((transaction) => {
      this.#saveSettingInTransaction(transaction, "routing-preset", {
        preset,
      });
      this.#saveSettingInTransaction(transaction, "auto-routing-mode", {
        mode: nextAutoMode,
      });
      this.#saveSettingInTransaction(
        transaction,
        "routing-policy-v2",
        nextPolicy,
      );
    });
  }

  /** How Auto balances model quality, speed, and cost. */
  public loadAutoRoutingMode(): "balanced" | "best_quality" | "lowest_cost" {
    return legacyPresetToAutoRoutingMode(this.loadRoutingPreset());
  }

  public saveAutoRoutingMode(
    mode: "balanced" | "best_quality" | "lowest_cost",
  ): void {
    if (
      mode !== "balanced" &&
      mode !== "best_quality" &&
      mode !== "lowest_cost"
    ) {
      throw new TypeError("Auto routing mode is invalid.");
    }
    this.saveRoutingPreset(
      mode === "best_quality"
        ? "maximum_quality"
        : mode === "lowest_cost"
          ? "cheapest_verified"
          : "balanced",
    );
  }

  #parseMigrationSnapshot(
    raw: unknown,
  ): PersistedRoutingPolicyMigrationSnapshotV1 | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }
    const rec = raw as Record<string, unknown>;
    if (
      typeof rec["capturedAt"] !== "string" ||
      !Number.isFinite(Date.parse(rec["capturedAt"])) ||
      (rec["reason"] !== "preset_reconciled" &&
        rec["reason"] !== "policy_reconciled")
    ) {
      return undefined;
    }
    const legacyAutoRoutingMode =
      rec["legacyAutoRoutingMode"] === "balanced" ||
      rec["legacyAutoRoutingMode"] === "best_quality" ||
      rec["legacyAutoRoutingMode"] === "lowest_cost"
        ? rec["legacyAutoRoutingMode"]
        : undefined;
    const legacyPreset = isPersistedRoutingPreset(rec["legacyPreset"])
      ? rec["legacyPreset"]
      : undefined;
    const v2Approach =
      rec["v2Approach"] === "auto" ||
      rec["v2Approach"] === "custom" ||
      rec["v2Approach"] === "manual"
        ? rec["v2Approach"]
        : undefined;
    const v2Preset =
      rec["v2Preset"] === "balanced" ||
      rec["v2Preset"] === "economy" ||
      rec["v2Preset"] === "maximum"
        ? rec["v2Preset"]
        : undefined;
    return {
      capturedAt: rec["capturedAt"],
      ...(legacyAutoRoutingMode ? { legacyAutoRoutingMode } : {}),
      ...(legacyPreset ? { legacyPreset } : {}),
      reason: rec["reason"],
      ...(v2Approach ? { v2Approach } : {}),
      ...(v2Preset ? { v2Preset } : {}),
    };
  }

  #parseRoutingPolicyV2(
    raw: Record<string, unknown> | undefined,
    legacyPreset: PersistedRoutingPresetV1,
  ): PersistedRoutingPolicyV2 {
    const fallbackPreset = legacyPresetToV2Preset(legacyPreset);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        ...DEFAULT_ROUTING_POLICY_V2,
        approach: legacyPreset === "custom" ? "custom" : "auto",
        preset: fallbackPreset,
      };
    }
    const approach: PersistedRoutingPolicyV2["approach"] =
      raw["approach"] === "manual" || raw["approach"] === "custom"
        ? raw["approach"]
        : "auto";
    const preset: PersistedRoutingPolicyV2["preset"] =
      raw["preset"] === "economy" || raw["preset"] === "maximum"
        ? raw["preset"]
        : "balanced";
    const manualFallbackAllowed = raw["manualFallbackAllowed"] === true;
    const rawManual = raw["manualSelection"];
    let manualSelection: PersistedRoutingRoleRefV1 | undefined;
    if (
      rawManual &&
      typeof rawManual === "object" &&
      !Array.isArray(rawManual)
    ) {
      const rec = rawManual as Record<string, unknown>;
      if (
        typeof rec["providerId"] === "string" &&
        rec["providerId"].trim().length > 0 &&
        typeof rec["model"] === "string" &&
        rec["model"].trim().length > 0
      ) {
        manualSelection = {
          model: rec["model"].trim().slice(0, 160),
          providerId: rec["providerId"].trim().slice(0, 64),
        };
      }
    }
    const migrationSnapshot = this.#parseMigrationSnapshot(
      raw["migrationSnapshot"],
    );
    const shadowModeEnabled = raw["shadowModeEnabled"] !== false;
    const customRoles: Record<string, PersistedRoutingRoleRefV1> = {};
    if (
      raw["customRoles"] &&
      typeof raw["customRoles"] === "object" &&
      !Array.isArray(raw["customRoles"])
    ) {
      for (const [role, entry] of Object.entries(
        raw["customRoles"] as Record<string, unknown>,
      )) {
        if (
          /^[a-z_]{1,40}$/u.test(role) &&
          entry &&
          typeof entry === "object" &&
          !Array.isArray(entry)
        ) {
          const rec = entry as Record<string, unknown>;
          if (
            typeof rec["providerId"] === "string" &&
            rec["providerId"].trim().length > 0 &&
            typeof rec["model"] === "string" &&
            rec["model"].trim().length > 0
          ) {
            customRoles[role] = {
              model: rec["model"].trim().slice(0, 160),
              providerId: rec["providerId"].trim().slice(0, 64),
            };
          }
        }
      }
    }
    const customFallbacks: PersistedRoutingRoleRefV1[] = [];
    if (Array.isArray(raw["customFallbacks"])) {
      for (const entry of raw["customFallbacks"].slice(0, 8)) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          if (
            typeof rec["providerId"] === "string" &&
            rec["providerId"].trim().length > 0 &&
            typeof rec["model"] === "string" &&
            rec["model"].trim().length > 0
          ) {
            customFallbacks.push({
              model: rec["model"].trim().slice(0, 160),
              providerId: rec["providerId"].trim().slice(0, 64),
            });
          }
        }
      }
    }
    const qualificationRecords = Array.isArray(raw["qualificationRecords"])
      ? raw["qualificationRecords"]
          .slice(0, 200)
          .filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) &&
              typeof entry === "object" &&
              !Array.isArray(entry),
          )
      : [];
    return {
      approach,
      customFallbacks,
      customRoles,
      manualFallbackAllowed,
      ...(manualSelection ? { manualSelection } : {}),
      ...(migrationSnapshot ? { migrationSnapshot } : {}),
      preset,
      qualificationRecords,
      shadowModeEnabled,
    };
  }

  public loadRoutingPolicyV2(): PersistedRoutingPolicyV2 {
    const rawPresetRow = this.#loadSetting<{ readonly preset?: unknown }>(
      "routing-preset",
    );
    const raw = this.#loadSetting<Record<string, unknown>>("routing-policy-v2");
    const legacyPreset = this.loadRoutingPreset();
    const parsed = this.#parseRoutingPolicyV2(raw, legacyPreset);
    // Reconcile pre-existing disagreeing profiles on read without mutating
    // SQLite: an explicitly saved legacy preset (such as Balanced) must never
    // be silently overridden by a stale V2 Maximum/Economy tier.
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      isPersistedRoutingPreset(rawPresetRow?.preset) &&
      parsed.approach !== "custom"
    ) {
      const expectedPreset = legacyPresetToV2Preset(rawPresetRow.preset);
      if (parsed.preset !== expectedPreset) {
        return {
          ...parsed,
          migrationSnapshot: parsed.migrationSnapshot ?? {
            capturedAt: new Date().toISOString(),
            legacyAutoRoutingMode: legacyPresetToAutoRoutingMode(
              rawPresetRow.preset,
            ),
            legacyPreset: rawPresetRow.preset,
            reason: "policy_reconciled",
            v2Approach: parsed.approach,
            v2Preset: parsed.preset,
          },
          preset: expectedPreset,
        };
      }
    }
    return parsed;
  }

  public saveRoutingPolicyV2(
    patch: Partial<Omit<PersistedRoutingPolicyV2, "manualSelection">> & {
      readonly manualSelection?: PersistedRoutingRoleRefV1 | null | undefined;
    },
  ): PersistedRoutingPolicyV2 {
    const rawPresetRow = this.#loadSetting<{ readonly preset?: unknown }>(
      "routing-preset",
    );
    const rawModeRow = this.#loadSetting<{ readonly mode?: unknown }>(
      "auto-routing-mode",
    );
    const raw = this.#loadSetting<Record<string, unknown>>("routing-policy-v2");
    const currentLegacyPreset = this.loadRoutingPreset();
    const current = this.#parseRoutingPolicyV2(raw, currentLegacyPreset);
    const hasManualPatch = "manualSelection" in patch;
    const nextManualSelection = hasManualPatch
      ? patch.manualSelection === null || patch.manualSelection === undefined
        ? undefined
        : {
            model: patch.manualSelection.model.trim().slice(0, 160),
            providerId: patch.manualSelection.providerId.trim().slice(0, 64),
          }
      : current.manualSelection;
    const nextApproach: PersistedRoutingPolicyV2["approach"] =
      patch.approach === "manual" ||
      patch.approach === "custom" ||
      patch.approach === "auto"
        ? patch.approach
        : current.approach;
    const nextPreset: PersistedRoutingPolicyV2["preset"] =
      patch.preset === "economy" ||
      patch.preset === "maximum" ||
      patch.preset === "balanced"
        ? patch.preset
        : current.preset;
    const hadDisagreement =
      raw !== undefined &&
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      isPersistedRoutingPreset(rawPresetRow?.preset) &&
      current.preset !== legacyPresetToV2Preset(rawPresetRow.preset);
    const rawLegacyMode:
      "balanced" | "best_quality" | "lowest_cost" | undefined =
      rawModeRow?.mode === "balanced" ||
      rawModeRow?.mode === "best_quality" ||
      rawModeRow?.mode === "lowest_cost"
        ? rawModeRow.mode
        : undefined;
    const nextMigrationSnapshot =
      patch.migrationSnapshot !== undefined
        ? patch.migrationSnapshot
        : hadDisagreement
          ? {
              capturedAt: new Date().toISOString(),
              ...(rawLegacyMode
                ? { legacyAutoRoutingMode: rawLegacyMode }
                : {}),
              ...(isPersistedRoutingPreset(rawPresetRow?.preset)
                ? { legacyPreset: rawPresetRow.preset }
                : {}),
              reason: "policy_reconciled" as const,
              v2Approach: current.approach,
              v2Preset: current.preset,
            }
          : current.migrationSnapshot;
    const next: PersistedRoutingPolicyV2 = {
      approach: nextApproach,
      customFallbacks: patch.customFallbacks ?? current.customFallbacks,
      customRoles: patch.customRoles ?? current.customRoles,
      manualFallbackAllowed:
        typeof patch.manualFallbackAllowed === "boolean"
          ? patch.manualFallbackAllowed
          : current.manualFallbackAllowed,
      ...(nextManualSelection &&
      nextManualSelection.providerId.length > 0 &&
      nextManualSelection.model.length > 0
        ? { manualSelection: nextManualSelection }
        : {}),
      ...(nextMigrationSnapshot
        ? { migrationSnapshot: nextMigrationSnapshot }
        : {}),
      preset: nextPreset,
      qualificationRecords: (
        patch.qualificationRecords ?? current.qualificationRecords
      ).slice(0, 200),
      shadowModeEnabled:
        typeof patch.shadowModeEnabled === "boolean"
          ? patch.shadowModeEnabled
          : current.shadowModeEnabled,
    };
    if (JSON.stringify(next).length > 120_000) {
      throw new TypeError("Routing policy configuration is too large.");
    }
    const shouldSyncLegacyPreset =
      patch.preset !== undefined ||
      (patch.approach === "custom" && currentLegacyPreset !== "local_only") ||
      (patch.approach === "auto" && currentLegacyPreset === "custom");
    const nextLegacyPreset: PersistedRoutingPresetV1 | undefined =
      shouldSyncLegacyPreset
        ? patch.preset !== undefined
          ? v2PresetToLegacyPreset(next.preset)
          : next.approach === "custom"
            ? "custom"
            : v2PresetToLegacyPreset(next.preset)
        : undefined;
    this.localState.transaction((transaction) => {
      this.#saveSettingInTransaction(transaction, "routing-policy-v2", next);
      if (nextLegacyPreset !== undefined) {
        this.#saveSettingInTransaction(transaction, "routing-preset", {
          preset: nextLegacyPreset,
        });
        this.#saveSettingInTransaction(transaction, "auto-routing-mode", {
          mode: legacyPresetToAutoRoutingMode(nextLegacyPreset),
        });
      }
    });
    return next;
  }

  /**
   * Restores the pre-reconciliation routing settings snapshot captured when
   * disagreeing legacy preset and V2 policy records were reconciled.
   */
  public restoreRoutingMigrationSnapshot(): boolean {
    const raw = this.#loadSetting<Record<string, unknown>>("routing-policy-v2");
    const currentLegacyPreset = this.loadRoutingPreset();
    const current = this.#parseRoutingPolicyV2(raw, currentLegacyPreset);
    const snapshot = current.migrationSnapshot;
    if (!snapshot) return false;
    const withoutSnapshot: Omit<PersistedRoutingPolicyV2, "migrationSnapshot"> =
      {
        approach: current.approach,
        customFallbacks: current.customFallbacks,
        customRoles: current.customRoles,
        manualFallbackAllowed: current.manualFallbackAllowed,
        ...(current.manualSelection
          ? { manualSelection: current.manualSelection }
          : {}),
        preset: current.preset,
        qualificationRecords: current.qualificationRecords,
        shadowModeEnabled: current.shadowModeEnabled,
      };
    const restoredPolicy: PersistedRoutingPolicyV2 = {
      ...withoutSnapshot,
      approach: snapshot.v2Approach ?? current.approach,
      preset: snapshot.v2Preset ?? current.preset,
    };
    const restoredLegacyPreset = snapshot.legacyPreset;
    const restoredAutoMode =
      snapshot.legacyAutoRoutingMode ??
      (restoredLegacyPreset
        ? legacyPresetToAutoRoutingMode(restoredLegacyPreset)
        : undefined);
    this.localState.transaction((transaction) => {
      this.#saveSettingInTransaction(
        transaction,
        "routing-policy-v2",
        restoredPolicy,
      );
      if (restoredLegacyPreset !== undefined) {
        this.#saveSettingInTransaction(transaction, "routing-preset", {
          preset: restoredLegacyPreset,
        });
      }
      if (restoredAutoMode !== undefined) {
        this.#saveSettingInTransaction(transaction, "auto-routing-mode", {
          mode: restoredAutoMode,
        });
      }
    });
    return true;
  }

  /** Per-subscription Local CLI default model overrides (or custom slugs). */
  public loadLocalCliDefaultModels(): Readonly<Record<string, string>> {
    const value = this.#loadSetting<Record<string, unknown>>(
      "local-cli-default-models",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, string> = {};
    for (const [providerId, model] of Object.entries(value)) {
      if (
        /^[a-z0-9_-]{1,32}$/u.test(providerId) &&
        typeof model === "string" &&
        /^[a-zA-Z0-9._:/-]{1,80}$/u.test(model) &&
        !model.startsWith("-") &&
        !model.includes("..") &&
        !model.includes("//")
      ) {
        result[providerId] = model;
      }
    }
    return result;
  }

  public saveLocalCliDefaultModels(
    models: Readonly<Record<string, string>>,
  ): void {
    const cleaned: Record<string, string> = {};
    const entries = Object.entries(models);
    if (entries.length > 16) {
      throw new TypeError("Too many local CLI model overrides.");
    }
    for (const [providerId, model] of entries) {
      if (!isValidProviderSlug(providerId) || !isValidModelSlug(model, 80)) {
        throw new TypeError("Local CLI default model setting is invalid.");
      }
      cleaned[providerId] = model;
    }
    this.#saveSetting("local-cli-default-models", cleaned);
  }

  /** Persisted live-discovered model lists per provider. */
  public loadProviderDiscoveredModels(): Readonly<
    Record<string, PersistedProviderDiscoveredModelsEntryV1>
  > {
    const value = this.#loadContextMetadata<Record<string, unknown>>(
      PROVIDER_DISCOVERED_MODELS_RESOURCE,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, PersistedProviderDiscoveredModelsEntryV1> = {};
    for (const [providerId, rawEntry] of Object.entries(value)) {
      if (
        !isValidProviderSlug(providerId) ||
        !rawEntry ||
        typeof rawEntry !== "object" ||
        Array.isArray(rawEntry)
      ) {
        continue;
      }
      const record = rawEntry as Record<string, unknown>;
      const fetchedAt = record["fetchedAt"];
      const rawModels = record["models"];
      if (
        typeof fetchedAt !== "string" ||
        fetchedAt.length > 64 ||
        !Number.isFinite(Date.parse(fetchedAt)) ||
        !Array.isArray(rawModels)
      ) {
        continue;
      }
      const models = [
        ...new Set(
          rawModels.filter((item): item is string => isValidModelSlug(item)),
        ),
      ].slice(0, MAX_PERMITTED_MODELS_PER_PROVIDER);
      result[providerId] = { fetchedAt, models };
    }
    return result;
  }

  public saveProviderDiscoveredModels(
    entries: Readonly<Record<string, PersistedProviderDiscoveredModelsEntryV1>>,
  ): void {
    const cleaned: Record<string, PersistedProviderDiscoveredModelsEntryV1> =
      {};
    const pairs = Object.entries(entries);
    if (pairs.length > 32) {
      throw new TypeError("Too many provider model discovery entries.");
    }
    for (const [providerId, entry] of pairs) {
      if (
        !isValidProviderSlug(providerId) ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof entry.fetchedAt !== "string" ||
        entry.fetchedAt.length > 64 ||
        !Number.isFinite(Date.parse(entry.fetchedAt)) ||
        !Array.isArray(entry.models)
      ) {
        throw new TypeError("Provider discovered models entry is invalid.");
      }
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const model of entry.models) {
        if (!isValidModelSlug(model)) {
          throw new TypeError("Provider discovered model slug is invalid.");
        }
        if (!seen.has(model)) {
          seen.add(model);
          deduped.push(model);
        }
      }
      if (deduped.length > MAX_PERMITTED_MODELS_PER_PROVIDER) {
        throw new TypeError("Too many discovered models for one provider.");
      }
      cleaned[providerId] = {
        fetchedAt: entry.fetchedAt,
        models: deduped,
      };
    }
    this.#saveContextMetadata(PROVIDER_DISCOVERED_MODELS_RESOURCE, cleaned);
  }

  /** Persisted manual per-provider model exclusions. */
  public loadProviderExcludedModels(): Readonly<
    Record<string, readonly string[]>
  > {
    const value = this.#loadContextMetadata<Record<string, unknown>>(
      PROVIDER_EXCLUDED_MODELS_RESOURCE,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, readonly string[]> = {};
    for (const [providerId, rawModels] of Object.entries(value)) {
      if (!isValidProviderSlug(providerId) || !Array.isArray(rawModels)) {
        continue;
      }
      const models = [
        ...new Set(
          rawModels.filter((item): item is string => isValidModelSlug(item)),
        ),
      ]
        .sort()
        .slice(0, MAX_PERMITTED_MODELS_PER_PROVIDER);
      if (models.length > 0) {
        result[providerId] = models;
      }
    }
    return result;
  }

  public saveProviderExcludedModels(
    entries: Readonly<Record<string, readonly string[]>>,
  ): void {
    const cleaned: Record<string, readonly string[]> = {};
    const pairs = Object.entries(entries);
    if (pairs.length > 32) {
      throw new TypeError("Too many provider model exclusion entries.");
    }
    for (const [providerId, rawModels] of pairs) {
      if (!isValidProviderSlug(providerId) || !Array.isArray(rawModels)) {
        throw new TypeError("Provider model exclusions entry is invalid.");
      }
      const deduped = [
        ...new Set(
          rawModels.map((model) => {
            if (!isValidModelSlug(model)) {
              throw new TypeError("Excluded model slug is invalid.");
            }
            return model;
          }),
        ),
      ].sort();
      if (deduped.length > MAX_PERMITTED_MODELS_PER_PROVIDER) {
        throw new TypeError("Too many excluded models for one provider.");
      }
      if (deduped.length > 0) {
        cleaned[providerId] = deduped;
      }
    }
    this.#saveContextMetadata(PROVIDER_EXCLUDED_MODELS_RESOURCE, cleaned);
  }

  public loadAutonomousEvalPolicy(): AutonomousEvalPolicyV1 {
    const value = this.#loadSetting<{
      readonly enabled?: unknown;
      readonly maxCycleBudgetUsd?: unknown;
      readonly maxWeeklyBudgetUsd?: unknown;
      readonly version?: unknown;
    }>("autonomous-eval-policy");
    if (!value || value.version !== 1) {
      return DEFAULT_AUTONOMOUS_EVAL_POLICY_V1;
    }
    const maxCycle =
      typeof value.maxCycleBudgetUsd === "number" &&
      Number.isFinite(value.maxCycleBudgetUsd) &&
      value.maxCycleBudgetUsd > 0 &&
      value.maxCycleBudgetUsd <= 5
        ? value.maxCycleBudgetUsd
        : DEFAULT_AUTONOMOUS_EVAL_POLICY_V1.maxCycleBudgetUsd;
    const maxWeekly =
      typeof value.maxWeeklyBudgetUsd === "number" &&
      Number.isFinite(value.maxWeeklyBudgetUsd) &&
      value.maxWeeklyBudgetUsd >= maxCycle &&
      value.maxWeeklyBudgetUsd <= 25
        ? value.maxWeeklyBudgetUsd
        : Math.max(
            maxCycle,
            DEFAULT_AUTONOMOUS_EVAL_POLICY_V1.maxWeeklyBudgetUsd,
          );
    return {
      enabled: value.enabled === true,
      maxCycleBudgetUsd: maxCycle,
      maxWeeklyBudgetUsd: maxWeekly,
    };
  }

  public saveAutonomousEvalPolicy(policy: AutonomousEvalPolicyV1): void {
    if (
      typeof policy.enabled !== "boolean" ||
      typeof policy.maxCycleBudgetUsd !== "number" ||
      !Number.isFinite(policy.maxCycleBudgetUsd) ||
      policy.maxCycleBudgetUsd <= 0 ||
      policy.maxCycleBudgetUsd > 5 ||
      typeof policy.maxWeeklyBudgetUsd !== "number" ||
      !Number.isFinite(policy.maxWeeklyBudgetUsd) ||
      policy.maxWeeklyBudgetUsd < policy.maxCycleBudgetUsd ||
      policy.maxWeeklyBudgetUsd > 25
    ) {
      throw new TypeError("Autonomous evaluation policy is invalid.");
    }
    this.#saveSetting("autonomous-eval-policy", {
      enabled: policy.enabled,
      maxCycleBudgetUsd: Number(policy.maxCycleBudgetUsd.toFixed(4)),
      maxWeeklyBudgetUsd: Number(policy.maxWeeklyBudgetUsd.toFixed(4)),
      version: 1,
    });
  }

  public loadWorkforcePolicy(): WorkforcePolicyV1 {
    const value = this.#loadSetting<Record<string, unknown>>(
      WORKFORCE_POLICY_RESOURCE,
    );
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      value["version"] !== 1
    ) {
      return DEFAULT_WORKFORCE_POLICY_V1;
    }
    return normalizeWorkforcePolicy(value, DEFAULT_WORKFORCE_POLICY_V1);
  }

  public saveWorkforcePolicy(
    policy: Partial<Omit<WorkforcePolicyV1, "version">> | WorkforcePolicyV1,
  ): WorkforcePolicyV1 {
    const current = this.loadWorkforcePolicy();
    const next = normalizeWorkforcePolicy(policy, current);
    this.#saveSetting(WORKFORCE_POLICY_RESOURCE, next);
    return next;
  }

  public loadRegionalPreferences(): RegionalPreferencesV1 {
    const value = this.#loadSetting<Record<string, unknown>>(
      REGIONAL_PREFERENCES_RESOURCE,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return DEFAULT_REGIONAL_PREFERENCES_V1;
    }
    return normalizeRegionalPreferencesV1(
      value,
      DEFAULT_REGIONAL_PREFERENCES_V1,
    );
  }

  public saveRegionalPreferences(
    patch:
      | Partial<Omit<RegionalPreferencesV1, "schemaVersion">>
      | RegionalPreferencesV1,
  ): RegionalPreferencesV1 {
    const current = this.loadRegionalPreferences();
    const rawUpdatedAt = (patch as { readonly updatedAt?: unknown }).updatedAt;
    const explicitUpdatedAt =
      typeof rawUpdatedAt === "string" &&
      rawUpdatedAt.trim().length > 0 &&
      Number.isFinite(Date.parse(rawUpdatedAt))
        ? rawUpdatedAt.trim()
        : undefined;
    const next = normalizeRegionalPreferencesV1(
      {
        ...patch,
        updatedAt: explicitUpdatedAt ?? new Date().toISOString(),
      },
      current,
    );
    this.#saveSetting(REGIONAL_PREFERENCES_RESOURCE, next);
    return next;
  }

  public loadPersistentAgents(): readonly PersistentAgentProfileView[] {
    const value = this.#loadSetting<Record<string, unknown>>(
      PERSISTENT_AGENTS_RESOURCE,
    );
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      value["version"] !== 1 ||
      !Array.isArray(value["agents"])
    ) {
      return [];
    }
    return (value["agents"] as unknown[])
      .map(normalisePersistentAgentProfile)
      .filter(
        (entry): entry is PersistentAgentProfileView => entry !== undefined,
      )
      .slice(0, MAX_PERSISTENT_AGENTS);
  }

  public savePersistentAgents(
    agents: readonly PersistentAgentProfileView[],
  ): void {
    if (!Array.isArray(agents) || agents.length > MAX_PERSISTENT_AGENTS) {
      throw new TypeError(
        `Persistent agents list must contain at most ${MAX_PERSISTENT_AGENTS} entries.`,
      );
    }
    const seenIds = new Set<string>();
    const validated: PersistentAgentProfileView[] = [];
    for (const entry of agents) {
      const normalised = assertPersistentAgentProfile(entry);
      if (seenIds.has(normalised.id)) {
        throw new TypeError(
          `Duplicate persistent agent id '${normalised.id}'.`,
        );
      }
      seenIds.add(normalised.id);
      validated.push(normalised);
    }
    this.#saveSetting(PERSISTENT_AGENTS_RESOURCE, {
      agents: validated,
      version: 1,
    });
  }

  public loadChiefOfStaffState(): ChiefOfStaffPersistedStateV1 {
    const raw = this.#loadSetting<Record<string, unknown>>(
      CHIEF_OF_STAFF_STATE_RESOURCE,
    );
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      raw["version"] !== 1
    ) {
      return { decisions: [], latestBriefing: null, version: 1 };
    }
    const rawDecisions = Array.isArray(raw["decisions"])
      ? raw["decisions"]
      : [];
    const decisions: ChiefOfStaffProposalDecisionRecordV1[] = [];
    for (const item of rawDecisions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const proposalId =
        typeof rec["proposalId"] === "string" ? rec["proposalId"].trim() : "";
      const status = rec["status"];
      const decidedAt =
        typeof rec["decidedAt"] === "string" ? rec["decidedAt"] : "";
      const actor = rec["actor"];
      if (
        !proposalId ||
        (status !== "claimed" &&
          status !== "completed" &&
          status !== "blocked" &&
          status !== "interrupted" &&
          status !== "failed" &&
          status !== "dismissed") ||
        !decidedAt ||
        (actor !== "desktop" && actor !== "companion" && actor !== "owner")
      ) {
        continue;
      }
      decisions.push({
        actor,
        ...(typeof rec["attemptId"] === "string" && rec["attemptId"].trim()
          ? { attemptId: rec["attemptId"] }
          : {}),
        ...(typeof rec["blockedReason"] === "string" &&
        rec["blockedReason"].trim()
          ? { blockedReason: rec["blockedReason"] }
          : {}),
        ...(typeof rec["claimedAt"] === "string" && rec["claimedAt"].trim()
          ? { claimedAt: rec["claimedAt"] }
          : {}),
        ...(typeof rec["completedAt"] === "string" && rec["completedAt"].trim()
          ? { completedAt: rec["completedAt"] }
          : {}),
        decidedAt,
        ...(rec["hidden"] === true ? { hidden: true } : {}),
        proposalId,
        ...(typeof rec["resultId"] === "string" && rec["resultId"].trim()
          ? { resultId: rec["resultId"] }
          : {}),
        status,
        ...(typeof rec["summary"] === "string" && rec["summary"].trim()
          ? { summary: rec["summary"] }
          : {}),
      });
    }
    const rawBriefing = raw["latestBriefing"];
    const latestBriefing =
      rawBriefing &&
      typeof rawBriefing === "object" &&
      !Array.isArray(rawBriefing)
        ? (rawBriefing as ChiefOfStaffBriefingView)
        : null;
    return {
      decisions: decisions.slice(-200),
      latestBriefing,
      version: 1,
    };
  }

  public saveChiefOfStaffState(state: ChiefOfStaffPersistedStateV1): void {
    this.#saveSetting(CHIEF_OF_STAFF_STATE_RESOURCE, {
      decisions: state.decisions.slice(-200),
      latestBriefing: state.latestBriefing ?? null,
      version: 1,
    });
  }

  public loadPersistentAgentMemories(): readonly PersistentAgentMemoryView[] {
    const value = this.#loadSetting<Record<string, unknown>>(
      PERSISTENT_AGENT_MEMORIES_RESOURCE,
    );
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      value["version"] !== 1 ||
      !Array.isArray(value["memories"])
    ) {
      return [];
    }
    return (value["memories"] as unknown[])
      .map(normalisePersistentAgentMemory)
      .filter(
        (entry): entry is PersistentAgentMemoryView => entry !== undefined,
      )
      .slice(0, MAX_PERSISTENT_AGENT_MEMORIES);
  }

  public savePersistentAgentMemories(
    memories: readonly PersistentAgentMemoryView[],
  ): void {
    if (
      !Array.isArray(memories) ||
      memories.length > MAX_PERSISTENT_AGENT_MEMORIES
    ) {
      throw new TypeError(
        `Persistent agent memories must contain at most ${MAX_PERSISTENT_AGENT_MEMORIES} entries.`,
      );
    }
    const seenIds = new Set<string>();
    const validated: PersistentAgentMemoryView[] = [];
    for (const entry of memories) {
      const normalised = assertPersistentAgentMemory(entry);
      if (seenIds.has(normalised.id)) {
        throw new TypeError(
          `Duplicate persistent agent memory id '${normalised.id}'.`,
        );
      }
      seenIds.add(normalised.id);
      validated.push(normalised);
    }
    this.#saveSetting(PERSISTENT_AGENT_MEMORIES_RESOURCE, {
      memories: validated,
      version: 1,
    });
  }

  public loadPersistentAgentActivity(): readonly PersistentAgentActivityView[] {
    const value = this.#loadSetting<Record<string, unknown>>(
      PERSISTENT_AGENT_ACTIVITY_RESOURCE,
    );
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      value["version"] !== 1 ||
      !Array.isArray(value["activities"])
    ) {
      return [];
    }
    return (value["activities"] as unknown[])
      .map(normalisePersistentAgentActivity)
      .filter(
        (entry): entry is PersistentAgentActivityView => entry !== undefined,
      )
      .slice(0, MAX_PERSISTENT_AGENT_ACTIVITIES);
  }

  public savePersistentAgentActivity(
    activities: readonly PersistentAgentActivityView[],
  ): void {
    if (
      !Array.isArray(activities) ||
      activities.length > MAX_PERSISTENT_AGENT_ACTIVITIES
    ) {
      throw new TypeError(
        `Persistent agent activity must contain at most ${MAX_PERSISTENT_AGENT_ACTIVITIES} entries.`,
      );
    }
    const seenIds = new Set<string>();
    const validated: PersistentAgentActivityView[] = [];
    for (const entry of activities) {
      const normalised = assertPersistentAgentActivity(entry);
      if (seenIds.has(normalised.id)) {
        throw new TypeError(
          `Duplicate persistent agent activity id '${normalised.id}'.`,
        );
      }
      seenIds.add(normalised.id);
      validated.push(normalised);
    }
    this.#saveSetting(PERSISTENT_AGENT_ACTIVITY_RESOURCE, {
      activities: validated,
      version: 1,
    });
  }

  public loadProviderCooldowns(nowMs = Date.now()): Record<string, number> {
    const value = this.#loadSetting<Record<string, unknown>>(
      "provider-cooldowns-v1",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return {};
    }
    const rawEntries =
      value["cooldowns"] &&
      typeof value["cooldowns"] === "object" &&
      !Array.isArray(value["cooldowns"])
        ? (value["cooldowns"] as Record<string, unknown>)
        : undefined;
    if (!rawEntries) return {};
    const out: Record<string, number> = {};
    for (const [key, expiresAt] of Object.entries(rawEntries)) {
      if (
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= 160 &&
        typeof expiresAt === "number" &&
        Number.isFinite(expiresAt) &&
        expiresAt > nowMs
      ) {
        out[key] = expiresAt;
      }
    }
    return out;
  }

  public saveProviderCooldowns(
    cooldowns: Readonly<Record<string, number>>,
    nowMs = Date.now(),
  ): void {
    const filtered: Record<string, number> = {};
    let count = 0;
    for (const [key, expiresAt] of Object.entries(cooldowns)) {
      if (count >= 200) break;
      if (
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= 160 &&
        typeof expiresAt === "number" &&
        Number.isFinite(expiresAt) &&
        expiresAt > nowMs
      ) {
        filtered[key] = expiresAt;
        count += 1;
      }
    }
    this.#saveSetting("provider-cooldowns-v1", {
      cooldowns: filtered,
      version: 1,
    });
  }

  public loadOnboardingState(): OnboardingStateV1 {
    const value =
      this.#loadSetting<Record<string, unknown>>("onboarding-state");
    if (!value || value["version"] !== 1) {
      return {
        approvedProviders: [],
        completed: false,
        dismissed: false,
        version: 1,
      };
    }
    const approvedProviders = Array.isArray(value["approvedProviders"])
      ? [
          ...new Set(
            value["approvedProviders"].filter((item): item is string =>
              isValidProviderSlug(item),
            ),
          ),
        ].sort()
      : [];
    const completedAt =
      typeof value["completedAt"] === "string" &&
      value["completedAt"].length <= 64 &&
      Number.isFinite(Date.parse(value["completedAt"]))
        ? value["completedAt"]
        : undefined;
    return {
      approvedProviders,
      completed: value["completed"] === true,
      ...(completedAt ? { completedAt } : {}),
      dismissed: value["dismissed"] === true,
      version: 1,
    };
  }

  public saveOnboardingState(state: OnboardingStateV1): void {
    if (
      state.version !== 1 ||
      typeof state.completed !== "boolean" ||
      typeof state.dismissed !== "boolean" ||
      !Array.isArray(state.approvedProviders)
    ) {
      throw new TypeError("Onboarding state is invalid.");
    }
    const approvedProviders = [
      ...new Set(
        state.approvedProviders.map((providerId) => {
          if (!isValidProviderSlug(providerId)) {
            throw new TypeError("Onboarding approved provider is invalid.");
          }
          return providerId;
        }),
      ),
    ].sort();
    this.#saveSetting("onboarding-state", {
      approvedProviders,
      completed: state.completed,
      ...(state.completedAt ? { completedAt: state.completedAt } : {}),
      dismissed: state.dismissed,
      version: 1,
    });
  }

  /** Persisted default model selection per provider. */
  public loadProviderDefaultModels(): Readonly<Record<string, string>> {
    const value = this.#loadContextMetadata<Record<string, unknown>>(
      PROVIDER_DEFAULT_MODELS_RESOURCE,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, string> = {};
    for (const [providerId, model] of Object.entries(value)) {
      if (isValidProviderSlug(providerId) && isValidModelSlug(model)) {
        result[providerId] = model;
      }
    }
    return result;
  }

  public saveProviderDefaultModels(
    models: Readonly<Record<string, string>>,
  ): void {
    const cleaned: Record<string, string> = {};
    const entries = Object.entries(models);
    if (entries.length > 32) {
      throw new TypeError("Too many provider default model overrides.");
    }
    for (const [providerId, model] of entries) {
      if (!isValidProviderSlug(providerId) || !isValidModelSlug(model)) {
        throw new TypeError("Provider default model setting is invalid.");
      }
      cleaned[providerId] = model;
    }
    this.#saveContextMetadata(PROVIDER_DEFAULT_MODELS_RESOURCE, cleaned);
  }

  public loadOrchestrationConcurrency(): "auto" | number {
    const state = this.#loadSetting<{
      readonly version?: unknown;
      readonly concurrency?: unknown;
    }>("orchestration-concurrency");
    const value = state?.concurrency;
    return state?.version === 1 &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= 32
      ? value
      : "auto";
  }

  public saveOrchestrationConcurrency(value: unknown): void {
    if (
      value !== "auto" &&
      (typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > 32)
    ) {
      throw new TypeError("Choose Auto or a worker limit from 1 to 32.");
    }
    this.#saveSetting("orchestration-concurrency", {
      version: 1,
      concurrency: value,
    });
  }

  /** Persisted Orchestrate role model overrides. */
  public loadOrchestrationRoutes(): PersistedOrchestrationRoutesV1 {
    const value = this.#loadContextMetadata<Record<string, unknown>>(
      ORCHESTRATION_ROUTES_RESOURCE,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const parseRole = (
      raw: unknown,
    ): PersistedOrchestrationRouteChoiceV1 | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return undefined;
      }
      const record = raw as Record<string, unknown>;
      if (
        !isValidProviderSlug(record["providerId"]) ||
        !isValidModelSlug(record["model"])
      ) {
        return undefined;
      }
      const engineId = isExecutionEngineId(record["engineId"])
        ? record["engineId"]
        : undefined;
      const reasoningEffort = isReasoningEffort(record["reasoningEffort"])
        ? record["reasoningEffort"]
        : undefined;
      return {
        ...(engineId ? { engineId } : {}),
        ...(record["locked"] === true ? { locked: true } : {}),
        model: record["model"],
        providerId: record["providerId"],
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    };
    const architect = parseRole(value["architect"]);
    const background = parseRole(value["background"]);
    const localWorker = parseRole(value["localWorker"]);
    const cloudEscalation = parseRole(value["cloudEscalation"]);
    const reviewer = parseRole(value["reviewer"]);
    const research = parseRole(value["research"]);
    const repair = parseRole(value["repair"]);
    const specialist = parseRole(value["specialist"]);

    return {
      ...(architect ? { architect } : {}),
      ...(background ? { background } : {}),
      ...(localWorker ? { localWorker } : {}),
      ...(cloudEscalation ? { cloudEscalation } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(research ? { research } : {}),
      ...(repair ? { repair } : {}),
      ...(specialist ? { specialist } : {}),
    };
  }

  public saveOrchestrationRoutes(routes: PersistedOrchestrationRoutesV1): void {
    const assertChoice = (
      choice: PersistedOrchestrationRouteChoiceV1 | undefined,
      role: string,
    ): PersistedOrchestrationRouteChoiceV1 | undefined => {
      if (choice === undefined) return undefined;
      if (
        !choice ||
        typeof choice !== "object" ||
        Array.isArray(choice) ||
        !isValidProviderSlug(choice.providerId) ||
        !isValidModelSlug(choice.model)
      ) {
        throw new TypeError(`Orchestration route for ${role} is invalid.`);
      }
      if (
        choice.engineId !== undefined &&
        !isExecutionEngineId(choice.engineId)
      ) {
        throw new TypeError(
          `Orchestration route engine for ${role} is invalid.`,
        );
      }
      if (
        choice.reasoningEffort !== undefined &&
        !isReasoningEffort(choice.reasoningEffort)
      ) {
        throw new TypeError(
          `Orchestration route reasoning effort for ${role} is invalid.`,
        );
      }
      return {
        ...(choice.engineId ? { engineId: choice.engineId } : {}),
        ...(choice.locked === true ? { locked: true } : {}),
        model: choice.model,
        providerId: choice.providerId,
        ...(choice.reasoningEffort
          ? { reasoningEffort: choice.reasoningEffort }
          : {}),
      };
    };
    const architect = assertChoice(routes.architect, "architect");
    const background = assertChoice(routes.background, "background");
    const localWorker = assertChoice(routes.localWorker, "localWorker");
    const cloudEscalation = assertChoice(
      routes.cloudEscalation,
      "cloudEscalation",
    );
    const reviewer = assertChoice(routes.reviewer, "reviewer");
    const research = assertChoice(routes.research, "research");
    const repair = assertChoice(routes.repair, "repair");
    const specialist = assertChoice(routes.specialist, "specialist");

    this.#saveContextMetadata(ORCHESTRATION_ROUTES_RESOURCE, {
      ...(architect ? { architect } : {}),
      ...(background ? { background } : {}),
      ...(localWorker ? { localWorker } : {}),
      ...(cloudEscalation ? { cloudEscalation } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(research ? { research } : {}),
      ...(repair ? { repair } : {}),
      ...(specialist ? { specialist } : {}),
    });
  }

  /**
   * Whether the owner allows orchestration on models whose price is unknown.
   * True by default so newly released or uncatalogued API models run cleanly;
   * can still be restricted explicitly in Settings.
   */
  public loadAllowUnknownPricedOrchestration(): boolean {
    const value = this.#loadSetting<{ readonly enabled?: unknown }>(
      "allow-unknown-priced-orchestration",
    );
    return value?.enabled !== false;
  }

  public saveAllowUnknownPricedOrchestration(enabled: boolean): void {
    this.#saveSetting("allow-unknown-priced-orchestration", { enabled });
  }

  /**
   * Providers the owner explicitly authorised for orchestration on models whose
   * price is unknown. Empty by default: unpriced routes fail closed unless the
   * global setting is enabled or the route's provider is listed here.
   */
  public loadAllowUnknownPricedProviders(): readonly string[] {
    const value = this.#loadSetting<{ readonly providers?: unknown }>(
      "allow-unknown-priced-providers",
    );
    const providers = value?.providers;
    return Array.isArray(providers)
      ? [
          ...new Set(
            providers
              .filter(
                (provider): provider is string => typeof provider === "string",
              )
              .map((provider) => provider.trim().toLowerCase())
              .filter((provider) => isValidProviderSlug(provider)),
          ),
        ].sort()
      : [];
  }

  public saveAllowUnknownPricedProviders(providerIds: readonly string[]): void {
    if (!Array.isArray(providerIds)) {
      throw new TypeError("Unknown-priced providers must be a list.");
    }
    const normalized: string[] = [];
    for (const provider of providerIds) {
      if (typeof provider !== "string") {
        throw new TypeError("Unknown-priced provider IDs must be strings.");
      }
      const trimmed = provider.trim().toLowerCase();
      if (!isValidProviderSlug(trimmed)) {
        throw new TypeError(
          `Unknown-priced provider ID '${provider}' is invalid.`,
        );
      }
      normalized.push(trimmed);
    }
    const unique = [...new Set(normalized)].sort();
    if (unique.length > 64) {
      throw new TypeError("Too many unknown-priced providers.");
    }
    this.#saveSetting("allow-unknown-priced-providers", {
      providers: unique,
    });
  }

  /** Tools the owner chose to "always allow" without asking each time. */
  public loadAlwaysAllowedTools(): readonly string[] {
    const value = this.#loadSetting<{ readonly tools?: unknown }>(
      "always-allowed-tools",
    );
    const tools = value?.tools;
    return Array.isArray(tools)
      ? tools.filter(
          (tool): tool is string =>
            typeof tool === "string" && TOOL_NAME_PATTERN.test(tool),
        )
      : [];
  }

  public saveAlwaysAllowedTools(tools: readonly string[]): void {
    const unique = [...new Set(tools)].sort();
    if (
      unique.length > 500 ||
      unique.some((tool) => !TOOL_NAME_PATTERN.test(tool))
    )
      throw new TypeError("Always-allowed tools are invalid.");
    this.#saveSetting("always-allowed-tools", { tools: unique });
  }

  public loadStandingToolPermissions(): readonly unknown[] {
    const value = this.#loadSetting<{
      readonly version?: unknown;
      readonly rules?: unknown;
    }>("standing-tool-permissions");
    return value?.version === 1 && Array.isArray(value.rules)
      ? value.rules.slice(0, 100)
      : [];
  }

  public saveStandingToolPermissions(rules: readonly JsonValue[]): void {
    if (rules.length > 100)
      throw new TypeError("Too many standing permissions.");
    this.#saveSetting("standing-tool-permissions", {
      version: 1,
      rules: [...rules],
    });
  }

  /** Record of the one-time Stage H0 always-allow migration and owner notice. */
  public loadToolApprovalMigrationNotice(): ToolApprovalMigrationNoticeV1 | null {
    const value = this.#loadSetting<{
      readonly dismissed?: unknown;
      readonly migratedAt?: unknown;
      readonly removedTools?: unknown;
      readonly version?: unknown;
    }>("tool-approval-migration-notice-v1");
    if (!value || value.version !== 1) return null;
    if (typeof value.migratedAt !== "string" || !value.migratedAt.trim()) {
      return null;
    }
    const removedTools = Array.isArray(value.removedTools)
      ? [
          ...new Set(
            value.removedTools.filter(
              (tool): tool is string =>
                typeof tool === "string" && TOOL_NAME_PATTERN.test(tool),
            ),
          ),
        ].sort()
      : [];
    return {
      dismissed: value.dismissed === true,
      migratedAt: value.migratedAt,
      removedTools,
      version: 1,
    };
  }

  public saveToolApprovalMigrationNotice(
    notice: ToolApprovalMigrationNoticeV1,
  ): void {
    if (
      notice.version !== 1 ||
      typeof notice.migratedAt !== "string" ||
      !notice.migratedAt.trim() ||
      typeof notice.dismissed !== "boolean"
    ) {
      throw new TypeError("Tool approval migration notice is invalid.");
    }
    const removedTools = [...new Set(notice.removedTools)].sort();
    if (
      removedTools.length > 500 ||
      removedTools.some((tool) => !TOOL_NAME_PATTERN.test(tool))
    ) {
      throw new TypeError("Removed tool list is invalid.");
    }
    this.#saveSetting("tool-approval-migration-notice-v1", {
      dismissed: notice.dismissed,
      migratedAt: notice.migratedAt,
      removedTools,
      version: 1,
    });
  }

  /**
   * Whether consumer subscription CLIs (`claude-cli`, `codex-cli`,
   * `antigravity-cli`, `gemini-cli`) may be used by unattended scheduled
   * tasks. Defaults to `false` (protected) to prevent automated account flags.
   */
  public loadAllowSubscriptionCliUnattended(): boolean {
    const value = this.#loadSetting<{ readonly allowed?: unknown }>(
      "allow-subscription-cli-unattended",
    );
    return value?.allowed === true;
  }

  public saveAllowSubscriptionCliUnattended(allowed: boolean): void {
    if (typeof allowed !== "boolean") {
      throw new TypeError(
        "Subscription CLI unattended toggle must be boolean.",
      );
    }
    this.#saveSetting("allow-subscription-cli-unattended", { allowed });
  }

  /**
   * Providers the owner turned off for confidential chat data (M10). Every
   * provider the owner has set up is trusted with confidential data unless it
   * is listed here; restricted secrets stay blocked from cloud providers
   * regardless. Replaces the older opt-in list, which is no longer read.
   */
  public loadConfidentialCloudBlockedProviders(): readonly string[] {
    const value = this.#loadSetting<{ readonly providers?: unknown }>(
      "confidential-cloud-blocked-providers",
    );
    const providers = value?.providers;
    return Array.isArray(providers)
      ? [
          ...new Set(
            providers.filter(
              (provider): provider is string =>
                typeof provider === "string" &&
                /^[a-z0-9_-]{1,32}$/u.test(provider),
            ),
          ),
        ].sort()
      : [];
  }

  public saveConfidentialCloudBlockedProviders(
    providers: readonly string[],
  ): void {
    const unique = [...new Set(providers)].sort();
    if (
      unique.length > 32 ||
      unique.some((provider) => !/^[a-z0-9_-]{1,32}$/u.test(provider))
    ) {
      throw new TypeError("Confidential cloud providers are invalid.");
    }
    this.#saveSetting("confidential-cloud-blocked-providers", {
      providers: unique,
    });
  }

  public loadDisabledProviders(): readonly string[] {
    const value = this.#loadSetting<{ readonly providers?: unknown }>(
      "disabled-providers",
    );
    const providers = value?.providers;
    return Array.isArray(providers)
      ? [
          ...new Set(
            providers.filter(
              (provider): provider is string =>
                typeof provider === "string" &&
                /^[a-z0-9_-]{1,32}$/u.test(provider),
            ),
          ),
        ].sort()
      : [];
  }

  public saveDisabledProviders(providers: readonly string[]): void {
    const unique = [...new Set(providers)].sort();
    if (
      unique.length > 32 ||
      unique.some((provider) => !/^[a-z0-9_-]{1,32}$/u.test(provider))
    ) {
      throw new TypeError("Disabled providers are invalid.");
    }
    this.#saveSetting("disabled-providers", {
      providers: unique,
    });
  }

  public loadAutomaticMemoryPreference(): FounderAutomaticMemoryPreference {
    let preference: unknown;
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly preference: unknown;
        }>("automatic-memory");
        if (result.status === "present") {
          preference = result.value?.preference;
        } else if (result.status === "absent") {
          preference = this.#latest<{ readonly preference: unknown }>(
            PREFERENCES_TABLE,
            "automatic-memory",
          )?.preference;
        }
      } else {
        preference = this.principalState.load<{ readonly preference: unknown }>(
          "automatic-memory",
        )?.preference;
      }
    } else {
      preference = this.#latest<{ readonly preference: unknown }>(
        PREFERENCES_TABLE,
        "automatic-memory",
      )?.preference;
    }
    return preference === "off" ? "off" : "on";
  }

  public saveAutomaticMemoryPreference(
    preference: FounderAutomaticMemoryPreference,
  ): void {
    if (preference !== "off" && preference !== "on") {
      throw new TypeError("Automatic memory preference is invalid.");
    }
    if (this.principalState) {
      this.principalState.save("automatic-memory", { preference });
    } else {
      this.#append(PREFERENCES_TABLE, "automatic-memory", { preference });
    }
  }

  /** Whether episodic recall searches past chats across all projects in this workspace. */
  public loadCrossProjectRecallPreference(): boolean {
    const saved = this.#readExplicitCrossProjectRecallPreference();
    if (saved !== undefined) return saved;
    // New users (no saved preference and zero existing conversations) start ON.
    // Existing users with prior conversations default OFF until prompted/opted in.
    return this.#allWorkspaceConversationSummaries().length === 0;
  }

  /** A new user's "on" is written down, so their first chat does not switch it off. */
  public keepCrossProjectRecallOnForNewUser(): void {
    if (
      this.#readExplicitCrossProjectRecallPreference() === undefined &&
      this.#allWorkspaceConversationSummaries().length === 0
    ) {
      this.saveCrossProjectRecallPreference(true);
    }
  }

  /** True once for existing users who have chats and no saved cross-project recall setting. */
  public shouldPromptCrossProjectRecall(): boolean {
    if (this.#readExplicitCrossProjectRecallPreference() !== undefined) {
      return false;
    }
    if (this.#allWorkspaceConversationSummaries().length === 0) {
      return false;
    }
    return !this.#isCrossProjectRecallPrompted();
  }

  public markCrossProjectRecallPrompted(): void {
    if (this.principalState) {
      this.principalState.save("cross-project-recall-prompted", {
        prompted: true,
      });
    }
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload: { prompted: true },
        resourceId: CROSS_PROJECT_RECALL_PROMPTED_RESOURCE,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  #readExplicitCrossProjectRecallPreference(): boolean | undefined {
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly enabled?: unknown;
        }>("cross-project-recall");
        if (
          result.status === "present" &&
          typeof result.value?.enabled === "boolean"
        ) {
          return result.value.enabled;
        }
      } else {
        const loaded = this.principalState.load<{ readonly enabled?: unknown }>(
          "cross-project-recall",
        );
        if (loaded !== undefined && typeof loaded.enabled === "boolean") {
          return loaded.enabled;
        }
      }
    }
    const local = this.localState.readCurrent<{ readonly enabled?: unknown }>(
      CONTEXT_METADATA_TABLE,
      this.scope,
      CROSS_PROJECT_RECALL_RESOURCE,
    )?.payload.enabled;
    return typeof local === "boolean" ? local : undefined;
  }

  #isCrossProjectRecallPrompted(): boolean {
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly prompted?: unknown;
        }>("cross-project-recall-prompted");
        if (result.status === "present" && result.value?.prompted === true) {
          return true;
        }
      } else {
        const loaded = this.principalState.load<{
          readonly prompted?: unknown;
        }>("cross-project-recall-prompted");
        if (loaded?.prompted === true) return true;
      }
    }
    return (
      this.localState.readCurrent<{ readonly prompted?: unknown }>(
        CONTEXT_METADATA_TABLE,
        this.scope,
        CROSS_PROJECT_RECALL_PROMPTED_RESOURCE,
      )?.payload.prompted === true
    );
  }

  public loadUndoneMemorySources(): UndoneMemorySourcesStateV1 {
    let raw: unknown;
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<unknown>(
          "undone-memory-sources",
        );
        if (result.status === "present") raw = result.value;
      } else {
        raw = this.principalState.load<unknown>("undone-memory-sources");
      }
    }
    if (raw === undefined) {
      raw = this.localState.readCurrent<unknown>(
        CONTEXT_METADATA_TABLE,
        this.scope,
        UNDONE_MEMORY_SOURCES_RESOURCE,
      )?.payload;
    }
    return normaliseUndoneMemorySourcesState(raw);
  }

  public recordUndoneMemorySource(input: {
    readonly conversationId: string;
    readonly messageHash: string;
    readonly normalizedFact: string;
    readonly suppressedAt?: string;
  }): UndoneMemorySourcesStateV1 {
    const conversationId = input.conversationId.trim().slice(0, 128);
    const messageHash = input.messageHash.trim().slice(0, 128);
    const normalizedFact = normaliseUndoneFactKey(input.normalizedFact);
    if (!conversationId || !messageHash || !normalizedFact) {
      throw new TypeError(
        "Undone memory source requires conversationId, messageHash, and normalizedFact.",
      );
    }
    const current = this.loadUndoneMemorySources();
    const suppressedAt =
      input.suppressedAt && Number.isFinite(Date.parse(input.suppressedAt))
        ? new Date(Date.parse(input.suppressedAt)).toISOString()
        : new Date().toISOString();
    const filtered = current.entries.filter(
      (entry) =>
        !(
          entry.conversationId === conversationId &&
          entry.messageHash === messageHash &&
          entry.normalizedFact === normalizedFact
        ),
    );
    const next: UndoneMemorySourcesStateV1 = {
      version: 1,
      entries: [
        ...filtered,
        { conversationId, messageHash, normalizedFact, suppressedAt },
      ].slice(-MAX_UNDONE_MEMORY_SOURCES),
      dismissedSensitiveHashes: current.dismissedSensitiveHashes,
    };
    this.#saveUndoneMemorySources(next);
    return next;
  }

  public isMemorySourceSuppressed(
    conversationId: string,
    messageHash: string,
    normalizedFact: string,
  ): boolean {
    const conv = conversationId.trim().slice(0, 128);
    const hash = messageHash.trim().slice(0, 128);
    const fact = normaliseUndoneFactKey(normalizedFact);
    if (!conv || !hash || !fact) return false;
    return this.loadUndoneMemorySources().entries.some(
      (entry) =>
        entry.conversationId === conv &&
        entry.messageHash === hash &&
        entry.normalizedFact === fact,
    );
  }

  public recordDismissedSensitivePromptHash(
    promptHash: string,
  ): UndoneMemorySourcesStateV1 {
    const cleaned = promptHash.trim().slice(0, 128);
    if (!cleaned) {
      throw new TypeError("Dismissed sensitive prompt hash must be non-empty.");
    }
    const current = this.loadUndoneMemorySources();
    const deduped = current.dismissedSensitiveHashes.filter(
      (item) => item !== cleaned,
    );
    const next: UndoneMemorySourcesStateV1 = {
      version: 1,
      entries: current.entries,
      dismissedSensitiveHashes: [...deduped, cleaned].slice(
        -MAX_UNDONE_MEMORY_SOURCES,
      ),
    };
    this.#saveUndoneMemorySources(next);
    return next;
  }

  public isSensitivePromptDismissed(promptHash: string): boolean {
    const cleaned = promptHash.trim().slice(0, 128);
    if (!cleaned) return false;
    return this.loadUndoneMemorySources().dismissedSensitiveHashes.includes(
      cleaned,
    );
  }

  #saveUndoneMemorySources(state: UndoneMemorySourcesStateV1): void {
    if (this.principalState) {
      this.principalState.save("undone-memory-sources", state);
    }
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload: state,
        resourceId: UNDONE_MEMORY_SOURCES_RESOURCE,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  public saveCrossProjectRecallPreference(enabled: boolean): void {
    if (typeof enabled !== "boolean") {
      throw new TypeError("Cross-project recall preference must be a boolean.");
    }
    if (this.principalState) {
      this.principalState.save("cross-project-recall", { enabled });
    }
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload: { enabled },
        resourceId: CROSS_PROJECT_RECALL_RESOURCE,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  /** Optional owner global custom instructions wired into ProjectInstructionsLoaderV1. */
  public loadGlobalInstructions(): string | undefined {
    if (this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly instructions?: unknown;
        }>("global-instructions");
        if (result.status === "present") {
          const text = result.value?.instructions;
          return typeof text === "string" && text.trim()
            ? text.trim()
            : undefined;
        }
      } else {
        const loaded = this.principalState.load<{
          readonly instructions?: unknown;
        }>("global-instructions");
        if (loaded !== undefined) {
          return typeof loaded.instructions === "string" &&
            loaded.instructions.trim()
            ? loaded.instructions.trim()
            : undefined;
        }
      }
    }
    const stored = this.localState.readCurrent<{
      readonly instructions?: unknown;
    }>(CONTEXT_METADATA_TABLE, this.scope, GLOBAL_INSTRUCTIONS_RESOURCE)
      ?.payload.instructions;
    return typeof stored === "string" && stored.trim()
      ? stored.trim()
      : undefined;
  }

  public saveGlobalInstructions(instructions: string): void {
    if (typeof instructions !== "string" || instructions.length > 65_536) {
      throw new TypeError("Global instructions must be valid text.");
    }
    const trimmed = instructions.trim();
    if (this.principalState) {
      this.principalState.save("global-instructions", {
        instructions: trimmed,
      });
    }
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload: { instructions: trimmed },
        resourceId: GLOBAL_INSTRUCTIONS_RESOURCE,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  /**
   * Loads persisted encrypted vector cache entries keyed by
   * `(entityId, contentHash, modelId)` from SQLite so restarts reload cached
   * vectors in ~0ms without re-embedding.
   */
  public loadVectorCache(
    kind: "conversation" | "memory",
  ): readonly PersistedVectorCacheEntryV1[] {
    const resourceId =
      kind === "memory"
        ? VECTOR_CACHE_MEMORY_RESOURCE
        : VECTOR_CACHE_CONVERSATION_RESOURCE;
    let raw: unknown;
    if (kind === "memory" && this.principalState) {
      if (this.principalState.loadResult) {
        const result = this.principalState.loadResult<{
          readonly entries?: unknown;
        }>(resourceId);
        if (result.status === "present") raw = result.value?.entries;
      } else {
        raw = this.principalState.load<{ readonly entries?: unknown }>(
          resourceId,
        )?.entries;
      }
    }
    if (raw === undefined) {
      raw = this.localState.readCurrent<{ readonly entries?: unknown }>(
        CONTEXT_METADATA_TABLE,
        this.scope,
        resourceId,
      )?.payload.entries;
    }
    if (!Array.isArray(raw)) return [];
    return raw
      .map(normaliseVectorCacheEntry)
      .filter(
        (entry): entry is PersistedVectorCacheEntryV1 => entry !== undefined,
      )
      .slice(0, MAX_VECTOR_CACHE_ENTRIES);
  }

  /** Persists encrypted vector cache entries keyed by `(entityId, contentHash, modelId)`. */
  public saveVectorCache(
    kind: "conversation" | "memory",
    entries: readonly PersistedVectorCacheEntryV1[],
  ): void {
    const resourceId =
      kind === "memory"
        ? VECTOR_CACHE_MEMORY_RESOURCE
        : VECTOR_CACHE_CONVERSATION_RESOURCE;
    const deduplicated = new Map<string, PersistedVectorCacheEntryV1>();
    for (const raw of entries) {
      const entry = normaliseVectorCacheEntry(raw);
      if (!entry) continue;
      deduplicated.set(
        `${entry.entityId}\u0000${entry.contentHash}\u0000${entry.modelId}`,
        entry,
      );
      if (deduplicated.size >= MAX_VECTOR_CACHE_ENTRIES) break;
    }
    const payload = { entries: [...deduplicated.values()] };
    if (kind === "memory" && this.principalState) {
      this.principalState.save(resourceId, payload);
    }
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload,
        resourceId,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  /**
   * Lists persisted project decisions from encrypted local state, optionally
   * filtered by `projectId` (or this repository's bound project when omitted).
   */
  public listProjectDecisions(
    projectId?: string,
  ): readonly ProjectDecisionRecordV1[] {
    if (projectId !== undefined) assertIdentifier(projectId, "projectId");
    const effectiveProjectId = projectId ?? this.projectId;
    const stored =
      this.localState.readCurrent<{
        readonly decisions?: readonly ProjectDecisionRecordV1[];
      }>(PROJECT_DECISIONS_TABLE, this.scope, PROJECT_DECISIONS_RESOURCE)
        ?.payload.decisions ?? [];
    return stored
      .filter(isValidProjectDecisionRecord)
      .filter(
        (record) =>
          effectiveProjectId === undefined ||
          record.projectId === effectiveProjectId,
      )
      .sort(compareProjectDecisions);
  }

  /** Creates or updates a project decision record in encrypted local state. */
  public saveProjectDecision(
    input: SaveProjectDecisionInputV1,
  ): ProjectDecisionRecordV1 {
    const title = normaliseDecisionText(input.title, "title", 1, 200);
    const decision = normaliseDecisionText(
      input.decision,
      "decision",
      1,
      4_000,
    );
    const rationale = normaliseDecisionText(
      input.rationale,
      "rationale",
      0,
      4_000,
    );
    if (input.id !== undefined) assertIdentifier(input.id, "decision id");
    if (input.projectId !== undefined) {
      assertIdentifier(input.projectId, "projectId");
    }
    if (input.sourceConversationId !== undefined) {
      assertIdentifier(input.sourceConversationId, "sourceConversationId");
    }
    if (
      input.status !== undefined &&
      input.status !== "active" &&
      input.status !== "superseded"
    ) {
      throw new TypeError("Project decision status is invalid.");
    }

    let saved: ProjectDecisionRecordV1 | undefined;
    this.localState.transaction((transaction) => {
      const current =
        transaction.readCurrent<{
          readonly decisions?: readonly ProjectDecisionRecordV1[];
        }>(PROJECT_DECISIONS_TABLE, this.scope, PROJECT_DECISIONS_RESOURCE)
          ?.payload.decisions ?? [];
      const valid = current.filter(isValidProjectDecisionRecord);
      const id = input.id ?? `dec_${randomUUID()}`;
      const existing = valid.find((record) => record.id === id);
      const resolvedProjectId =
        input.projectId ?? existing?.projectId ?? this.projectId;
      if (!resolvedProjectId) {
        throw new TypeError("projectId must be a safe identifier.");
      }
      assertIdentifier(resolvedProjectId, "projectId");
      const now = new Date().toISOString();
      const sourceConversationId =
        "sourceConversationId" in input
          ? input.sourceConversationId
          : existing?.sourceConversationId;
      saved = {
        createdAt: existing?.createdAt ?? now,
        decision,
        id,
        projectId: resolvedProjectId,
        rationale,
        ...(sourceConversationId !== undefined ? { sourceConversationId } : {}),
        status: input.status ?? existing?.status ?? "active",
        title,
        updatedAt: now,
      };
      const next = [...valid.filter((record) => record.id !== id), saved].sort(
        compareProjectDecisions,
      );
      if (next.length > MAX_PROJECT_DECISIONS) {
        throw new TypeError("Too many project decisions.");
      }
      transaction.replaceCurrent({
        payload: { decisions: next },
        resourceId: PROJECT_DECISIONS_RESOURCE,
        scope: this.scope,
        table: PROJECT_DECISIONS_TABLE,
      });
    });
    if (!saved) throw new TypeError("Project decision save failed.");
    return saved;
  }

  /** Updates an existing project decision by id. */
  public updateProjectDecision(
    input: UpdateProjectDecisionInputV1,
  ): ProjectDecisionRecordV1 {
    assertIdentifier(input.decisionId, "decisionId");
    const nextTitle =
      input.title !== undefined
        ? normaliseDecisionText(input.title, "title", 1, 200)
        : undefined;
    const rawDecision =
      input.summary !== undefined ? input.summary : input.decision;
    const nextDecision =
      rawDecision !== undefined
        ? normaliseDecisionText(rawDecision, "decision", 1, 2_000)
        : undefined;
    const nextRationale =
      input.rationale !== undefined
        ? normaliseDecisionText(input.rationale, "rationale", 0, 4_000)
        : undefined;
    if (
      input.status !== undefined &&
      input.status !== "active" &&
      input.status !== "superseded"
    ) {
      throw new TypeError("Project decision status is invalid.");
    }

    let updated: ProjectDecisionRecordV1 | undefined;
    this.localState.transaction((transaction) => {
      const current =
        transaction.readCurrent<{
          readonly decisions?: readonly ProjectDecisionRecordV1[];
        }>(PROJECT_DECISIONS_TABLE, this.scope, PROJECT_DECISIONS_RESOURCE)
          ?.payload.decisions ?? [];
      const valid = current.filter(isValidProjectDecisionRecord);
      const existing = valid.find((record) => record.id === input.decisionId);
      if (!existing) {
        throw new TypeError("Project decision was not found.");
      }
      const now = new Date().toISOString();
      updated = {
        ...existing,
        decision: nextDecision ?? existing.decision,
        rationale: nextRationale ?? existing.rationale,
        status: input.status ?? existing.status,
        title: nextTitle ?? existing.title,
        updatedAt: now,
      };
      const next = [
        ...valid.filter((record) => record.id !== existing.id),
        updated,
      ].sort(compareProjectDecisions);
      transaction.replaceCurrent({
        payload: { decisions: next },
        resourceId: PROJECT_DECISIONS_RESOURCE,
        scope: this.scope,
        table: PROJECT_DECISIONS_TABLE,
      });
    });
    if (!updated) throw new TypeError("Project decision update failed.");
    return updated;
  }

  /** Deletes one project decision by id; returns true if a record was removed. */
  public deleteProjectDecision(id: string): boolean {
    assertIdentifier(id, "decision id");
    let deleted = false;
    this.localState.transaction((transaction) => {
      const current =
        transaction.readCurrent<{
          readonly decisions?: readonly ProjectDecisionRecordV1[];
        }>(PROJECT_DECISIONS_TABLE, this.scope, PROJECT_DECISIONS_RESOURCE)
          ?.payload.decisions ?? [];
      const valid = current.filter(isValidProjectDecisionRecord);
      const next = valid.filter((record) => record.id !== id);
      if (next.length === valid.length) return;
      deleted = true;
      transaction.replaceCurrent({
        payload: { decisions: next },
        resourceId: PROJECT_DECISIONS_RESOURCE,
        scope: this.scope,
        table: PROJECT_DECISIONS_TABLE,
      });
    });
    return deleted;
  }

  #append<T>(table: string, resourceId: string, payload: T): void {
    this.localState.transaction((transaction) => {
      this.#appendInTransaction(transaction, table, resourceId, payload);
    });
  }

  #appendInTransaction<T>(
    transaction: Parameters<LocalStateStore["transaction"]>[0] extends (
      transaction: infer Transaction,
    ) => unknown
      ? Transaction
      : never,
    table: string,
    resourceId: string,
    payload: T,
  ): void {
    transaction.appendHistory({
      payload,
      resourceId,
      scope: this.scope,
      table,
    });
  }

  /**
   * Settings added in the reboot keep only their latest value; values saved
   * earlier in the legacy preferences table are still read.
   */
  #loadSetting<T>(resource: string): T | undefined {
    return (
      this.#latest<T>(SETTINGS_TABLE, resource) ??
      this.#latest<T>(PREFERENCES_TABLE, resource)
    );
  }

  #saveSetting<T>(resource: string, payload: T): void {
    this.localState.transaction((transaction) => {
      this.#saveSettingInTransaction(transaction, resource, payload);
    });
  }

  #saveSettingInTransaction<T>(
    transaction: LocalStateTransaction,
    resource: string,
    payload: T,
  ): void {
    this.#appendInTransaction(transaction, SETTINGS_TABLE, resource, payload);
    transaction.pruneSuperseded(SETTINGS_TABLE, this.scope, resource);
  }

  #loadContextMetadata<T>(resourceId: string): T | undefined {
    return this.localState.readCurrent<T>(
      CONTEXT_METADATA_TABLE,
      this.scope,
      resourceId,
    )?.payload;
  }

  #saveContextMetadata<T>(resourceId: string, payload: T): void {
    this.localState.transaction((transaction) => {
      transaction.replaceCurrent({
        payload,
        resourceId,
        scope: this.scope,
        table: CONTEXT_METADATA_TABLE,
      });
    });
  }

  #latest<T>(table: string, resourceId: string): T | undefined {
    return this.localState.latestHistory<T>(table, this.scope, resourceId)
      ?.payload;
  }

  #isConversationDeleted(conversationId: string): boolean {
    return (
      this.#latest<FounderConversationTombstone>(
        CONVERSATION_LIFECYCLE_TABLE,
        conversationId,
      )?.reason === "user_deleted"
    );
  }
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be a safe identifier.`);
  }
}

function assertConversationTailIsCurrent(
  current: ConversationStateSnapshot | undefined,
  candidate: ConversationStateSnapshot,
): void {
  if (!current) return;
  if (candidate.events.length < current.events.length) {
    throw new TypeError(
      "Conversation changed while this operation was running.",
    );
  }
  for (let index = 0; index < current.events.length; index += 1) {
    const expected = current.events[index];
    const proposed = candidate.events[index];
    if (
      !expected ||
      !proposed ||
      expected.id !== proposed.id ||
      expected.sequence !== proposed.sequence ||
      expected.eventHash !== proposed.eventHash
    ) {
      throw new TypeError(
        "Conversation changed while this operation was running.",
      );
    }
  }
}

/** Checks one saved record on its own: shape, owner, run and content hash. */
function assertChatRunIntegrity(
  scope: CanonicalScopeV2,
  runId: string,
  record: ChatRunRecordV1,
): void {
  assertChatRunRecordV1(record);
  assertScopeEquals(scope, record.scope, "Persisted chat run");
  if (record.runId !== runId) {
    throw new TypeError("Persisted chat run identity is invalid.");
  }
  const { recordHash, ...withoutHash } = record;
  const expected = createHash("sha256")
    .update(stableJson(withoutHash), "utf8")
    .digest("hex");
  if (recordHash !== expected) {
    throw new TypeError("Persisted chat run hash is invalid.");
  }
}

function latestValidChatRun(
  scope: CanonicalScopeV2,
  runId: string,
  records: readonly ChatRunRecordV1[],
): ChatRunRecordV1 | undefined {
  let previous: ChatRunRecordV1 | undefined;
  for (const record of records) {
    assertChatRunIntegrity(scope, runId, record);
    if (previous) assertChatRunAppend(previous, record);
    else if (record.revision !== 1 || record.previousRecordHash !== undefined) {
      throw new TypeError("Persisted chat run must begin at revision one.");
    }
    previous = record;
  }
  return previous;
}

function assertChatRunConversationAnchor(
  transaction: LocalStateTransaction,
  scope: CanonicalScopeV2,
  run: ChatRunRecordV1,
): void {
  const snapshot = transaction.latestHistory<ConversationStateSnapshot>(
    CONVERSATION_TABLE,
    scope,
    run.conversationId,
  )?.payload;
  const event = snapshot?.events.find(
    (candidate) => candidate.id === run.userEventId,
  );
  if (
    !snapshot ||
    snapshot.conversationId !== run.conversationId ||
    !event ||
    event.type !== "conversation.message_added" ||
    event.message.role !== "user" ||
    event.eventHash !== run.userEventDigest ||
    createHash("sha256").update(event.message.content, "utf8").digest("hex") !==
      run.request.promptDigest
  ) {
    throw new TypeError("Chat run user-event anchor is invalid.");
  }
}

function assertChatRunAppend(
  current: ChatRunRecordV1 | undefined,
  next: ChatRunRecordV1,
): void {
  if (!current) {
    if (next.revision !== 1 || next.previousRecordHash !== undefined) {
      throw new TypeError("Initial chat run revision is invalid.");
    }
    return;
  }
  if (
    next.revision !== current.revision + 1 ||
    next.previousRecordHash !== current.recordHash
  ) {
    throw new TypeError("Chat run update is stale or unchained.");
  }
  if (current.status === "completed" || current.status === "abandoned") {
    throw new TypeError("Terminal chat run cannot be changed.");
  }
  for (const key of [
    "contractVersion",
    "conversationId",
    "createdAt",
    "runId",
    "userEventDigest",
    "userEventId",
  ] as const) {
    if (next[key] !== current[key]) {
      throw new TypeError(`Chat run ${key} is immutable.`);
    }
  }
  assertScopeEquals(current.scope, next.scope, "Updated chat run");
  if (stableJson(current.request) !== stableJson(next.request)) {
    throw new TypeError("Chat run request is immutable.");
  }
  if (
    current.memoryConsideredAt !== undefined &&
    next.memoryConsideredAt !== current.memoryConsideredAt
  ) {
    throw new TypeError("Chat run memory consideration is immutable.");
  }
  if (next.attempts.length < current.attempts.length) {
    throw new TypeError("Chat run attempts cannot be removed.");
  }
  if (next.attempts.length > current.attempts.length + 1) {
    throw new TypeError("Chat run can append only one attempt per revision.");
  }
  const stableCount =
    next.attempts.length === current.attempts.length
      ? Math.max(0, current.attempts.length - 1)
      : current.attempts.length;
  for (let index = 0; index < stableCount; index += 1) {
    if (
      stableJson(next.attempts[index]) !== stableJson(current.attempts[index])
    ) {
      throw new TypeError("Completed chat run attempts are immutable.");
    }
  }
  if (next.attempts.length === current.attempts.length + 1) {
    if (current.status !== "retryable") {
      throw new TypeError("Only a retryable chat run may append an attempt.");
    }
    return;
  }
  const priorAttempt = current.attempts.at(-1);
  const nextAttempt = next.attempts.at(-1);
  if (
    !priorAttempt ||
    !nextAttempt ||
    priorAttempt.attemptId !== nextAttempt.attemptId
  ) {
    throw new TypeError("Chat run attempt identity is immutable.");
  }
  const transitions: Record<string, readonly string[]> = {
    prepared: [
      "cancel_requested",
      "cancelled",
      "failed",
      "interrupted",
      "running",
    ],
    running: [
      "cancel_requested",
      "cancelled",
      "completed",
      "failed",
      "interrupted",
      "reconciliation_required",
    ],
    cancel_requested: [
      "cancelled",
      "failed",
      "interrupted",
      "reconciliation_required",
    ],
    reconciliation_required: ["reconciliation_required"],
  };
  if (
    priorAttempt.status !== nextAttempt.status &&
    !transitions[priorAttempt.status]?.includes(nextAttempt.status)
  ) {
    throw new TypeError("Chat run attempt transition is invalid.");
  }
}

function assertScopeEquals(
  expected: CanonicalScopeV2,
  actual: CanonicalScopeV2,
  label: string,
): void {
  if (
    expected.tenantId !== actual.tenantId ||
    expected.userId !== actual.userId ||
    expected.workspaceId !== actual.workspaceId
  ) {
    throw new TypeError(`${label} does not match the active scope.`);
  }
}

function conversationOriginResource(conversationId: string): string {
  return `conversation-origin-${createHash("sha256")
    .update(conversationId, "utf8")
    .digest("hex")
    .slice(0, 32)}`;
}

function compareConversationSummaries(
  left: FounderConversationSummary,
  right: FounderConversationSummary,
): number {
  const pinOrder = Number(right.pinned === true) - Number(left.pinned === true);
  return pinOrder || right.updatedAt.localeCompare(left.updatedAt);
}

function normaliseDecisionText(
  value: unknown,
  label: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new TypeError(`Project decision ${label} must be text.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw new TypeError(
      `Project decision ${label} must be between ${minLength} and ${maxLength} characters.`,
    );
  }
  return trimmed;
}

function isValidProjectDecisionRecord(
  value: unknown,
): value is ProjectDecisionRecordV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["id"]) &&
    typeof record["projectId"] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["projectId"]) &&
    typeof record["title"] === "string" &&
    record["title"].trim().length > 0 &&
    typeof record["decision"] === "string" &&
    record["decision"].trim().length > 0 &&
    typeof record["rationale"] === "string" &&
    (record["status"] === "active" || record["status"] === "superseded") &&
    (record["sourceConversationId"] === undefined ||
      (typeof record["sourceConversationId"] === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(
          record["sourceConversationId"],
        ))) &&
    typeof record["createdAt"] === "string" &&
    Number.isFinite(Date.parse(record["createdAt"])) &&
    typeof record["updatedAt"] === "string" &&
    Number.isFinite(Date.parse(record["updatedAt"]))
  );
}

function compareProjectDecisions(
  left: ProjectDecisionRecordV1,
  right: ProjectDecisionRecordV1,
): number {
  const statusOrder =
    Number(left.status === "superseded") -
    Number(right.status === "superseded");
  return (
    statusOrder ||
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

function normalisePersistedChatRunMetadata(
  value: unknown,
): PersistedChatRunMetadataV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const assistantMessageId =
    typeof record["assistantMessageId"] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["assistantMessageId"])
      ? record["assistantMessageId"]
      : undefined;
  const userMessageId =
    typeof record["userMessageId"] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record["userMessageId"])
      ? record["userMessageId"]
      : undefined;
  const author: PersistedRunAuthorV1 | undefined =
    record["author"] === "owner" || record["author"] === "collaborator"
      ? record["author"]
      : undefined;
  const citations = Array.isArray(record["citations"])
    ? record["citations"]
        .map(normalisePersistedCitation)
        .filter((item): item is PersistedCitationV1 => item !== undefined)
        .slice(0, MAX_PERSISTED_CITATIONS)
    : undefined;
  const memorySaved = Array.isArray(record["memorySaved"])
    ? record["memorySaved"]
        .map(normalisePersistedMemorySaved)
        .filter((item): item is PersistedMemorySavedV1 => item !== undefined)
        .slice(0, MAX_PERSISTED_MEMORY_TELEMETRY)
    : undefined;
  const memoryUsed = Array.isArray(record["memoryUsed"])
    ? record["memoryUsed"]
        .map(normalisePersistedMemoryUsed)
        .filter((item): item is PersistedMemoryUsedV1 => item !== undefined)
        .slice(0, MAX_PERSISTED_MEMORY_TELEMETRY)
    : undefined;
  const thinking =
    typeof record["thinking"] === "string" && record["thinking"].length > 0
      ? record["thinking"].slice(0, MAX_PERSISTED_THINKING_CHARS)
      : undefined;
  const route = normalisePersistedRunRoute(record["route"]);
  const toolSteps = Array.isArray(record["toolSteps"])
    ? record["toolSteps"]
        .map(normalisePersistedToolStep)
        .filter((step): step is PersistedToolStepV1 => step !== undefined)
        .slice(0, MAX_PERSISTED_TOOL_STEPS)
    : undefined;
  if (
    assistantMessageId === undefined &&
    author === undefined &&
    (!citations || citations.length === 0) &&
    (!memorySaved || memorySaved.length === 0) &&
    (!memoryUsed || memoryUsed.length === 0) &&
    thinking === undefined &&
    route === undefined &&
    (!toolSteps || toolSteps.length === 0) &&
    userMessageId === undefined
  ) {
    return undefined;
  }
  return {
    ...(assistantMessageId !== undefined ? { assistantMessageId } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(citations && citations.length > 0 ? { citations } : {}),
    ...(memorySaved && memorySaved.length > 0 ? { memorySaved } : {}),
    ...(memoryUsed && memoryUsed.length > 0 ? { memoryUsed } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolSteps && toolSteps.length > 0 ? { toolSteps } : {}),
    ...(userMessageId !== undefined ? { userMessageId } : {}),
  };
}

function normaliseVectorCacheEntry(
  value: unknown,
): PersistedVectorCacheEntryV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const entityId =
    typeof record["entityId"] === "string" ? record["entityId"].trim() : "";
  const contentHash =
    typeof record["contentHash"] === "string"
      ? record["contentHash"].trim()
      : "";
  const modelId =
    typeof record["modelId"] === "string" ? record["modelId"].trim() : "";
  const rawVector = record["vector"];
  if (
    !entityId ||
    entityId.length > 256 ||
    !/^[a-f0-9]{16,64}$/u.test(contentHash) ||
    !modelId ||
    modelId.length > 128 ||
    !Array.isArray(rawVector) ||
    rawVector.length === 0 ||
    rawVector.length > 4_096
  ) {
    return undefined;
  }
  const vector: number[] = [];
  for (const item of rawVector) {
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    vector.push(item);
  }
  return { contentHash, entityId, modelId, vector };
}

function normaliseUndoneFactKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "")
    .replace(/\s+/gu, " ")
    .slice(0, 500);
}

function normaliseUndoneMemorySourcesState(
  value: unknown,
): UndoneMemorySourcesStateV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { version: 1, entries: [], dismissedSensitiveHashes: [] };
  }
  const record = value as Record<string, unknown>;
  const entries = Array.isArray(record["entries"])
    ? record["entries"]
        .map((entry): UndoneMemorySourceEntryV1 | undefined => {
          if (
            typeof entry !== "object" ||
            entry === null ||
            Array.isArray(entry)
          ) {
            return undefined;
          }
          const e = entry as Record<string, unknown>;
          const conversationId =
            typeof e["conversationId"] === "string"
              ? e["conversationId"].trim().slice(0, 128)
              : "";
          const messageHash =
            typeof e["messageHash"] === "string"
              ? e["messageHash"].trim().slice(0, 128)
              : "";
          const normalizedFact =
            typeof e["normalizedFact"] === "string"
              ? normaliseUndoneFactKey(e["normalizedFact"])
              : "";
          const suppressedAt =
            typeof e["suppressedAt"] === "string" &&
            Number.isFinite(Date.parse(e["suppressedAt"]))
              ? new Date(Date.parse(e["suppressedAt"])).toISOString()
              : "";
          if (
            !conversationId ||
            !messageHash ||
            !normalizedFact ||
            !suppressedAt
          ) {
            return undefined;
          }
          return { conversationId, messageHash, normalizedFact, suppressedAt };
        })
        .filter((item): item is UndoneMemorySourceEntryV1 => item !== undefined)
        .slice(-MAX_UNDONE_MEMORY_SOURCES)
    : [];
  const dismissedSensitiveHashes = Array.isArray(
    record["dismissedSensitiveHashes"],
  )
    ? record["dismissedSensitiveHashes"]
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().slice(0, 128))
        .filter((item) => item.length > 0)
        .slice(-MAX_UNDONE_MEMORY_SOURCES)
    : [];
  return { version: 1, entries, dismissedSensitiveHashes };
}

function normalisePersistedMemorySaved(
  value: unknown,
): PersistedMemorySavedV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const recordId =
    typeof record["recordId"] === "string"
      ? record["recordId"].trim().slice(0, 128)
      : "";
  const text =
    typeof record["text"] === "string"
      ? record["text"].trim().slice(0, 1_000)
      : "";
  const action =
    record["action"] === "added" ||
    record["action"] === "updated" ||
    record["action"] === "superseded"
      ? record["action"]
      : undefined;
  const scope =
    record["scope"] === "user_private" ||
    record["scope"] === "workspace_private"
      ? record["scope"]
      : undefined;
  if (!recordId || !text || !action || !scope) return undefined;
  const messageHash =
    typeof record["messageHash"] === "string" &&
    record["messageHash"].trim().length > 0
      ? record["messageHash"].trim().slice(0, 128)
      : undefined;
  const supersededIds = Array.isArray(record["supersededIds"])
    ? record["supersededIds"]
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().slice(0, 128))
        .filter((item) => item.length > 0)
        .slice(0, 32)
    : undefined;
  return {
    action,
    ...(messageHash !== undefined ? { messageHash } : {}),
    recordId,
    scope,
    ...(supersededIds && supersededIds.length > 0 ? { supersededIds } : {}),
    text,
  };
}

function normalisePersistedMemoryUsed(
  value: unknown,
): PersistedMemoryUsedV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const recordId =
    typeof record["recordId"] === "string"
      ? record["recordId"].trim().slice(0, 128)
      : "";
  const text =
    typeof record["text"] === "string"
      ? record["text"].trim().slice(0, 1_000)
      : "";
  const scope =
    record["scope"] === "user_private" ||
    record["scope"] === "workspace_private"
      ? record["scope"]
      : undefined;
  if (!recordId || !text || !scope) return undefined;
  const pinned =
    typeof record["pinned"] === "boolean" ? record["pinned"] : undefined;
  const score =
    typeof record["score"] === "number" && Number.isFinite(record["score"])
      ? record["score"]
      : undefined;
  const sourceConversationId =
    typeof record["sourceConversationId"] === "string" &&
    record["sourceConversationId"].trim().length > 0
      ? record["sourceConversationId"].trim().slice(0, 128)
      : undefined;
  const sourceConversationTitle =
    typeof record["sourceConversationTitle"] === "string" &&
    record["sourceConversationTitle"].trim().length > 0
      ? record["sourceConversationTitle"].trim().slice(0, 240)
      : undefined;
  const sourceDate =
    typeof record["sourceDate"] === "string" &&
    record["sourceDate"].trim().length > 0
      ? record["sourceDate"].trim().slice(0, 64)
      : undefined;
  const projectName =
    typeof record["projectName"] === "string" &&
    record["projectName"].trim().length > 0
      ? record["projectName"].trim().slice(0, 160)
      : undefined;
  const shortLabel =
    typeof record["shortLabel"] === "string" &&
    record["shortLabel"].trim().length > 0
      ? record["shortLabel"].trim().slice(0, 80)
      : undefined;
  return {
    ...(pinned !== undefined ? { pinned } : {}),
    ...(projectName !== undefined ? { projectName } : {}),
    recordId,
    scope,
    ...(score !== undefined ? { score } : {}),
    ...(shortLabel !== undefined ? { shortLabel } : {}),
    ...(sourceConversationId !== undefined ? { sourceConversationId } : {}),
    ...(sourceConversationTitle !== undefined
      ? { sourceConversationTitle }
      : {}),
    ...(sourceDate !== undefined ? { sourceDate } : {}),
    text,
  };
}

function normalisePersistedCitation(
  value: unknown,
): PersistedCitationV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const sourceId =
    typeof record["sourceId"] === "string"
      ? record["sourceId"].trim().slice(0, 128)
      : "";
  const locator =
    typeof record["locator"] === "string"
      ? record["locator"].trim().slice(0, 2_048)
      : "";
  const title =
    typeof record["title"] === "string"
      ? Array.from(record["title"], (ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code <= 31 || code === 127 ? " " : ch;
        })
          .join("")
          .trim()
          .slice(0, 300)
      : "";
  const classification =
    typeof record["classification"] === "string"
      ? record["classification"].trim().slice(0, 32)
      : "public";
  const claim =
    typeof record["claim"] === "string"
      ? Array.from(record["claim"], (ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code <= 31 || code === 127 ? " " : ch;
        })
          .join("")
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 240)
      : "";
  if (!sourceId || !locator || !title) return undefined;
  return {
    ...(claim ? { claim } : {}),
    classification,
    locator,
    sourceId,
    title,
  };
}

function normalisePersistedRunRoute(
  value: unknown,
): PersistedRunRouteV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const providerId =
    typeof record["providerId"] === "string"
      ? record["providerId"].trim().slice(0, 128)
      : "";
  const model =
    typeof record["model"] === "string"
      ? record["model"].trim().slice(0, 256)
      : "";
  const displayName =
    typeof record["displayName"] === "string"
      ? record["displayName"].trim().slice(0, 256)
      : "";
  const reason =
    typeof record["reason"] === "string"
      ? record["reason"].trim().slice(0, 500)
      : "";
  if (!providerId || !model || !displayName) return undefined;
  return { displayName, model, providerId, reason };
}

function normalisePersistedToolStep(
  value: unknown,
): PersistedToolStepV1 | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const id =
    typeof record["id"] === "string" ? record["id"].trim().slice(0, 128) : "";
  const name =
    typeof record["name"] === "string"
      ? record["name"].trim().slice(0, 200)
      : "";
  const label =
    typeof record["label"] === "string"
      ? record["label"].trim().slice(0, 200)
      : "";
  const phase =
    record["phase"] === "proposed" ||
    record["phase"] === "running" ||
    record["phase"] === "completed"
      ? record["phase"]
      : undefined;
  const status: PersistedToolStepStatusV1 | undefined =
    record["status"] === "running" ||
    record["status"] === "completed" ||
    record["status"] === "failed" ||
    record["status"] === "denied"
      ? record["status"]
      : undefined;
  const round =
    typeof record["round"] === "number" &&
    Number.isSafeInteger(record["round"]) &&
    record["round"] >= 1
      ? record["round"]
      : undefined;
  if (!id || !name || !label || !phase || !status || round === undefined) {
    return undefined;
  }
  const argsPreview =
    typeof record["argsPreview"] === "string" &&
    record["argsPreview"].length > 0
      ? record["argsPreview"].slice(0, 2_000)
      : undefined;
  const outputPreview =
    typeof record["outputPreview"] === "string" &&
    record["outputPreview"].length > 0
      ? record["outputPreview"].slice(0, 2_000)
      : undefined;
  const durationMs =
    typeof record["durationMs"] === "number" &&
    Number.isFinite(record["durationMs"]) &&
    record["durationMs"] >= 0
      ? Math.round(record["durationMs"])
      : undefined;
  return {
    ...(argsPreview !== undefined ? { argsPreview } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    id,
    label,
    name,
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    phase,
    round,
    status,
  };
}

const VALID_PERSISTENT_AGENT_ROLE_TEMPLATES = new Set<string>([
  "chief_of_staff",
  "personal_assistant",
  "marketing_manager",
  "sales_outreach",
  "operations_admin",
  "engineering_lead",
  "research_scientist",
  "business_analyst",
  "qa_director",
  "custom",
]);

const VALID_PERSISTENT_AGENT_MEMORY_SCOPES = new Set<string>([
  "agent_private",
  "project",
  "user_private",
]);

const VALID_PERSISTENT_AGENT_TRIGGER_KINDS = new Set<string>([
  "manual",
  "schedule",
  "heartbeat_email",
  "heartbeat_calendar",
  "heartbeat_github",
  "heartbeat_web",
  "heartbeat_follow_ups",
  "heartbeat_business",
]);

const VALID_PERSISTENT_AGENT_CLASSIFICATIONS = new Set<string>([
  "public",
  "internal",
  "confidential",
  "restricted",
]);

const VALID_PERSISTENT_AGENT_ACTIVITY_KINDS = new Set<string>([
  "run",
  "briefing",
  "delegation",
  "trigger",
  "permission_revoked",
  "paused",
  "resumed",
]);

const VALID_PERSISTENT_AGENT_ACTIVITY_STATUSES = new Set<string>([
  "completed",
  "blocked",
  "denied",
  "failed",
]);

function isSafeAgentIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function assertCleanStringList(
  value: unknown,
  label: string,
  maxItems: number,
  maxChars: number,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new TypeError(
      `${label} must be an array of at most ${maxItems} items.`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new TypeError(`${label} entries must be strings.`);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > maxChars) {
      throw new TypeError(
        `${label} entries must be 1..${maxChars} characters.`,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function assertIdentifierList(
  value: unknown,
  label: string,
  maxItems: number,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new TypeError(
      `${label} must be an array of at most ${maxItems} items.`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (!isSafeAgentIdentifier(item)) {
      throw new TypeError(`${label} must contain safe identifiers.`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function assertPersistentAgentTrigger(
  value: unknown,
): PersistentAgentTriggerView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Persistent agent trigger must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (!isSafeAgentIdentifier(record["id"])) {
    throw new TypeError("Persistent agent trigger id is invalid.");
  }
  if (
    typeof record["kind"] !== "string" ||
    !VALID_PERSISTENT_AGENT_TRIGGER_KINDS.has(record["kind"])
  ) {
    throw new TypeError("Persistent agent trigger kind is invalid.");
  }
  if (typeof record["enabled"] !== "boolean") {
    throw new TypeError("Persistent agent trigger enabled must be a boolean.");
  }
  const cooldown = record["cooldownMinutes"];
  if (
    typeof cooldown !== "number" ||
    !Number.isFinite(cooldown) ||
    cooldown < 0 ||
    cooldown > 10_080
  ) {
    throw new TypeError("Persistent agent trigger cooldownMinutes is invalid.");
  }
  const scheduleId = record["scheduleId"];
  if (scheduleId !== undefined && !isSafeAgentIdentifier(scheduleId)) {
    throw new TypeError("Persistent agent trigger scheduleId is invalid.");
  }
  const lastTriggeredAt = record["lastTriggeredAt"];
  if (lastTriggeredAt !== undefined && !isValidTimestamp(lastTriggeredAt)) {
    throw new TypeError("Persistent agent trigger lastTriggeredAt is invalid.");
  }
  return {
    id: record["id"],
    kind: record["kind"] as PersistentAgentTriggerKind,
    enabled: record["enabled"],
    cooldownMinutes: Math.round(cooldown),
    ...(scheduleId !== undefined ? { scheduleId } : {}),
    ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
  };
}

function assertPersistentAgentBudget(
  value: unknown,
): PersistentAgentBudgetView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Persistent agent budget must be an object.");
  }
  const record = value as Record<string, unknown>;
  const perRun = record["maxCostUsdCentsPerRun"];
  const perDay = record["maxCostUsdCentsPerDay"];
  const maxRuns = record["maxRunsPerDay"];
  if (
    typeof perRun !== "number" ||
    !Number.isFinite(perRun) ||
    perRun < 0 ||
    perRun > 50_000
  ) {
    throw new TypeError("Persistent agent maxCostUsdCentsPerRun is invalid.");
  }
  if (
    typeof perDay !== "number" ||
    !Number.isFinite(perDay) ||
    perDay < 0 ||
    perDay > 100_000
  ) {
    throw new TypeError("Persistent agent maxCostUsdCentsPerDay is invalid.");
  }
  if (
    typeof maxRuns !== "number" ||
    !Number.isSafeInteger(maxRuns) ||
    maxRuns < 1 ||
    maxRuns > 500
  ) {
    throw new TypeError("Persistent agent maxRunsPerDay is invalid.");
  }
  return {
    maxCostUsdCentsPerRun: Math.round(perRun),
    maxCostUsdCentsPerDay: Math.round(perDay),
    maxRunsPerDay: maxRuns,
  };
}

function assertPersistentAgentProfile(
  value: unknown,
): PersistentAgentProfileView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Persistent agent profile must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (record["schemaVersion"] !== 1) {
    throw new TypeError("Persistent agent schemaVersion must be 1.");
  }
  if (!isSafeAgentIdentifier(record["id"])) {
    throw new TypeError("Persistent agent id is invalid.");
  }
  if (
    typeof record["name"] !== "string" ||
    record["name"].trim().length === 0 ||
    record["name"].trim().length > 120
  ) {
    throw new TypeError("Persistent agent name is invalid.");
  }
  if (
    typeof record["roleTemplate"] !== "string" ||
    !VALID_PERSISTENT_AGENT_ROLE_TEMPLATES.has(record["roleTemplate"])
  ) {
    throw new TypeError("Persistent agent roleTemplate is invalid.");
  }
  if (
    typeof record["purpose"] !== "string" ||
    record["purpose"].length > 2_000
  ) {
    throw new TypeError("Persistent agent purpose is invalid.");
  }
  if (
    typeof record["instructions"] !== "string" ||
    record["instructions"].length > 16_000
  ) {
    throw new TypeError("Persistent agent instructions are invalid.");
  }
  if (
    typeof record["memoryScope"] !== "string" ||
    !VALID_PERSISTENT_AGENT_MEMORY_SCOPES.has(record["memoryScope"])
  ) {
    throw new TypeError("Persistent agent memoryScope is invalid.");
  }
  const maxDelegationDepth = record["maxDelegationDepth"];
  if (
    typeof maxDelegationDepth !== "number" ||
    !Number.isSafeInteger(maxDelegationDepth) ||
    maxDelegationDepth < 0 ||
    maxDelegationDepth > PERSISTENT_AGENT_HARD_MAX_DELEGATION_DEPTH
  ) {
    throw new TypeError(
      `Persistent agent maxDelegationDepth must be an integer between 0 and ${PERSISTENT_AGENT_HARD_MAX_DELEGATION_DEPTH}.`,
    );
  }
  if (!Array.isArray(record["triggers"]) || record["triggers"].length > 16) {
    throw new TypeError("Persistent agent triggers are invalid.");
  }
  if (record["status"] !== "active" && record["status"] !== "paused") {
    throw new TypeError("Persistent agent status is invalid.");
  }
  if (
    record["scheduleId"] !== undefined &&
    !isSafeAgentIdentifier(record["scheduleId"])
  ) {
    throw new TypeError("Persistent agent scheduleId is invalid.");
  }
  let modelPreference:
    { readonly providerId: string; readonly modelId: string } | undefined;
  if (record["modelPreference"] !== undefined) {
    const mp = record["modelPreference"];
    if (typeof mp !== "object" || mp === null || Array.isArray(mp)) {
      throw new TypeError("Persistent agent modelPreference is invalid.");
    }
    const mpRec = mp as Record<string, unknown>;
    if (
      typeof mpRec["providerId"] !== "string" ||
      mpRec["providerId"].trim().length === 0 ||
      mpRec["providerId"].trim().length > 64 ||
      typeof mpRec["modelId"] !== "string" ||
      mpRec["modelId"].trim().length === 0 ||
      mpRec["modelId"].trim().length > 256
    ) {
      throw new TypeError("Persistent agent modelPreference is invalid.");
    }
    modelPreference = {
      providerId: mpRec["providerId"].trim(),
      modelId: mpRec["modelId"].trim(),
    };
  }
  if (!isValidTimestamp(record["createdAt"])) {
    throw new TypeError("Persistent agent createdAt is invalid.");
  }
  if (!isValidTimestamp(record["updatedAt"])) {
    throw new TypeError("Persistent agent updatedAt is invalid.");
  }
  if (
    record["lastRunAt"] !== undefined &&
    !isValidTimestamp(record["lastRunAt"])
  ) {
    throw new TypeError("Persistent agent lastRunAt is invalid.");
  }
  const spentToday = record["spentTodayUsdCents"];
  if (
    typeof spentToday !== "number" ||
    !Number.isFinite(spentToday) ||
    spentToday < 0
  ) {
    throw new TypeError("Persistent agent spentTodayUsdCents is invalid.");
  }
  const runsToday = record["runsToday"];
  if (
    typeof runsToday !== "number" ||
    !Number.isSafeInteger(runsToday) ||
    runsToday < 0
  ) {
    throw new TypeError("Persistent agent runsToday is invalid.");
  }
  return {
    schemaVersion: 1,
    id: record["id"],
    name: record["name"].trim(),
    roleTemplate: record["roleTemplate"] as PersistentAgentRoleTemplateId,
    purpose: record["purpose"].trim(),
    instructions: record["instructions"].trim(),
    responsibilities: assertCleanStringList(
      record["responsibilities"],
      "responsibilities",
      32,
      500,
    ),
    nonGoals: assertCleanStringList(record["nonGoals"], "nonGoals", 32, 500),
    assignedProjectIds: assertIdentifierList(
      record["assignedProjectIds"],
      "assignedProjectIds",
      32,
    ),
    permittedFolderIds: assertCleanStringList(
      record["permittedFolderIds"],
      "permittedFolderIds",
      32,
      512,
    ),
    approvedTools: assertCleanStringList(
      record["approvedTools"],
      "approvedTools",
      64,
      128,
    ),
    memoryScope: record["memoryScope"] as PersistentAgentMemoryScope,
    sharedProjectMemoryIds: assertIdentifierList(
      record["sharedProjectMemoryIds"],
      "sharedProjectMemoryIds",
      32,
    ),
    budget: assertPersistentAgentBudget(record["budget"]),
    maxDelegationDepth,
    triggers: (record["triggers"] as unknown[]).map(
      assertPersistentAgentTrigger,
    ),
    status: record["status"],
    ...(record["scheduleId"] !== undefined
      ? { scheduleId: record["scheduleId"] }
      : {}),
    ...(modelPreference ? { modelPreference } : {}),
    createdAt: record["createdAt"],
    updatedAt: record["updatedAt"],
    ...(record["lastRunAt"] !== undefined
      ? { lastRunAt: record["lastRunAt"] }
      : {}),
    spentTodayUsdCents: Math.round(spentToday),
    runsToday,
  };
}

function normalisePersistentAgentProfile(
  value: unknown,
): PersistentAgentProfileView | undefined {
  try {
    return assertPersistentAgentProfile(value);
  } catch {
    return undefined;
  }
}

function assertPersistentAgentMemory(
  value: unknown,
): PersistentAgentMemoryView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Persistent agent memory must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (!isSafeAgentIdentifier(record["id"])) {
    throw new TypeError("Persistent agent memory id is invalid.");
  }
  if (!isSafeAgentIdentifier(record["agentId"])) {
    throw new TypeError("Persistent agent memory agentId is invalid.");
  }
  if (
    typeof record["scope"] !== "string" ||
    !VALID_PERSISTENT_AGENT_MEMORY_SCOPES.has(record["scope"])
  ) {
    throw new TypeError("Persistent agent memory scope is invalid.");
  }
  const projectId = record["projectId"];
  if (projectId !== undefined && !isSafeAgentIdentifier(projectId)) {
    throw new TypeError("Persistent agent memory projectId is invalid.");
  }
  if (record["scope"] === "project" && projectId === undefined) {
    throw new TypeError(
      "Persistent agent memory with project scope requires projectId.",
    );
  }
  if (
    typeof record["content"] !== "string" ||
    record["content"].trim().length === 0 ||
    record["content"].length > 16_000
  ) {
    throw new TypeError("Persistent agent memory content is invalid.");
  }
  if (
    typeof record["classification"] !== "string" ||
    !VALID_PERSISTENT_AGENT_CLASSIFICATIONS.has(record["classification"])
  ) {
    throw new TypeError("Persistent agent memory classification is invalid.");
  }
  if (
    typeof record["provenance"] !== "string" ||
    record["provenance"].trim().length === 0 ||
    record["provenance"].trim().length > 256
  ) {
    throw new TypeError("Persistent agent memory provenance is invalid.");
  }
  if (!isValidTimestamp(record["createdAt"])) {
    throw new TypeError("Persistent agent memory createdAt is invalid.");
  }
  return {
    id: record["id"],
    agentId: record["agentId"],
    scope: record["scope"] as PersistentAgentMemoryScope,
    ...(projectId !== undefined ? { projectId } : {}),
    content: record["content"].trim(),
    classification: record[
      "classification"
    ] as PersistentAgentMemoryView["classification"],
    provenance: record["provenance"].trim(),
    createdAt: record["createdAt"],
  };
}

function normalisePersistentAgentMemory(
  value: unknown,
): PersistentAgentMemoryView | undefined {
  try {
    return assertPersistentAgentMemory(value);
  } catch {
    return undefined;
  }
}

function assertPersistentAgentActivity(
  value: unknown,
): PersistentAgentActivityView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Persistent agent activity must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (!isSafeAgentIdentifier(record["id"])) {
    throw new TypeError("Persistent agent activity id is invalid.");
  }
  if (!isSafeAgentIdentifier(record["agentId"])) {
    throw new TypeError("Persistent agent activity agentId is invalid.");
  }
  if (
    typeof record["agentName"] !== "string" ||
    record["agentName"].trim().length === 0 ||
    record["agentName"].trim().length > 120
  ) {
    throw new TypeError("Persistent agent activity agentName is invalid.");
  }
  if (
    typeof record["kind"] !== "string" ||
    !VALID_PERSISTENT_AGENT_ACTIVITY_KINDS.has(record["kind"])
  ) {
    throw new TypeError("Persistent agent activity kind is invalid.");
  }
  if (
    typeof record["status"] !== "string" ||
    !VALID_PERSISTENT_AGENT_ACTIVITY_STATUSES.has(record["status"])
  ) {
    throw new TypeError("Persistent agent activity status is invalid.");
  }
  if (
    typeof record["summary"] !== "string" ||
    record["summary"].length > 2_000
  ) {
    throw new TypeError("Persistent agent activity summary is invalid.");
  }
  const cost = record["costUsdCents"];
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
    throw new TypeError("Persistent agent activity costUsdCents is invalid.");
  }
  const delegatedByAgentId = record["delegatedByAgentId"];
  if (
    delegatedByAgentId !== undefined &&
    !isSafeAgentIdentifier(delegatedByAgentId)
  ) {
    throw new TypeError(
      "Persistent agent activity delegatedByAgentId is invalid.",
    );
  }
  if (!isValidTimestamp(record["createdAt"])) {
    throw new TypeError("Persistent agent activity createdAt is invalid.");
  }
  return {
    id: record["id"],
    agentId: record["agentId"],
    agentName: record["agentName"].trim(),
    kind: record["kind"] as PersistentAgentActivityView["kind"],
    status: record["status"] as PersistentAgentActivityView["status"],
    summary: record["summary"].trim(),
    costUsdCents: Math.round(cost),
    ...(delegatedByAgentId !== undefined ? { delegatedByAgentId } : {}),
    createdAt: record["createdAt"],
  };
}

function normalisePersistentAgentActivity(
  value: unknown,
): PersistentAgentActivityView | undefined {
  try {
    return assertPersistentAgentActivity(value);
  } catch {
    return undefined;
  }
}
