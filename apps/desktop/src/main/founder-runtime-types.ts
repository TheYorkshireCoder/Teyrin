import type * as ActionsModule from "@teyrin/actions" with {
  "resolution-mode": "import",
};
import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type * as ContextEngineModule from "@teyrin/context-engine" with {
  "resolution-mode": "import",
};
import type {
  AuthenticatedControlPlaneSessionV2,
  CanonicalMessage,
  ChatRunArtifactLocatorV1,
  DataClassification,
  DesktopChatStreamEventV2,
  DesktopChatToolProgressV1,
  MemoryCategory,
  ResearchProviderKind,
  SourceCitation,
  WebResearchPreference,
  JsonObject,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { DocumentWorkerGuestRunner } from "@teyrin/document-worker" with {
  "resolution-mode": "import",
};
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type { LocalStateStore } from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};
import type * as ResearchFabricModule from "@teyrin/research-fabric" with {
  "resolution-mode": "import",
};
import type { ScheduledTasksEngineV1 } from "@teyrin/scheduler" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import type { FollowUpLedgerService } from "./follow-up-ledger.js";
import type { SkillLearningService } from "./skill-learning.js";
import type { PlanModelAccessV1 } from "./subscription.js";
import { HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1 } from "./autonomy-presets.js";
import type { CdpHostV1 } from "./browser-cdp-driver.js";
import type {
  BrowserControlManager,
  BrowserControlStateV1,
} from "./browser-control.js";
import type { AutoShadowLogV1 } from "./auto-shadow-router.js";
import type { CompanionEphemeralAttachmentBlockV1 } from "./companion-bridge.js";
import type { FounderChatIntent } from "./chat-intent.js";
import type { createCodeSandbox } from "./code-sandbox.js";
import type {
  CodeTerminalManager,
  TerminalEventV1,
  TerminalStatusEventV1,
} from "./code-terminal.js";
import type { ToolchainReportV1 } from "./code-toolchains.js";
import type {
  CodeProgressEventV1,
  CodeRemoteStatusV1,
  CodeWorkspaces,
} from "./code-workspaces.js";
import type {
  ComputerControlManagerV1,
  ComputerControlStateV1,
} from "./computer-control.js";
import type {
  ConnectedServicesV1,
  ToolWriteGateV1,
  ToolWriteRequestV1,
} from "./connector-tools.js";
import type { ConversationMemoryService } from "./conversation-memory.js";
import type { DeployCredentials } from "./deploy-credentials.js";
import type { DocumentAuthoring } from "./document-authoring.js";
import type {
  DesktopArtifactViewV1,
  DesktopDocumentRuntime,
} from "./document-runtime.js";
import type { HostGit } from "./host-git.js";
import type {
  ConfidentialOptInProviderId,
  FounderRouteProviderId,
  LocalCliDetectorCache,
  RuntimeProviderDefinition,
} from "./local-cli-providers.js";
import type { LocalSemanticEmbedder } from "./local-embedder.js";
import type { LocalResourceManagerV1 } from "./local-resource-manager.js";
import type { McpHub } from "./mcp-hub.js";
import type { ModelCatalogueStore } from "./model-catalogue-store.js";
import type { ModelQualityTier } from "./model-routes.js";
import type { ExternalRoutingPriorsStoreV1 } from "./external-routing-priors.js";
import type { ModelScorecardStoreV1 } from "./model-scorecard.js";
import type {
  DesktopOrchestratorRunInputV1,
  DesktopOrchestratorRuntimeV1,
  OrchestrationAgentActivityViewV1,
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
  TrustedVerifierCommandRunnerV1,
} from "./orchestrator-runtime.js";
import type { PersonalCalendarStore } from "./personal-calendar-store.js";
import type { PersonalMailStore } from "./personal-mail-store.js";
import type {
  IncognitoSessionStore,
  PrivateVaultService,
} from "./private-vault.js";
import type { ProjectSettingsStore } from "./project-settings-store.js";
import type {
  FounderProviderDefinition,
  FounderProviderGuidanceV1,
  FounderProviderId,
} from "./provider-profiles.js";
import type {
  ToolApprovalPolicyEvaluationV1,
  ToolApproverV1,
} from "./tool-approval.js";
import type { RunUsageV1, UsageLog } from "./usage-log.js";
import type { WebResearchQueryConfirmationV1 } from "./web-research-session.js";
import type { DesktopWorkspaceFileRuntime } from "./workspace-file-runtime.js";
import type { FounderDesktopRuntime } from "./founder-runtime.js";
import type { TaskRouteDecisionV1 } from "./task-router.js";

export type { OrchestrationAgentActivityViewV1 };

export interface FounderMemoryView {
  readonly category: string;
  readonly classification: string;
  readonly confidence: number;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly history: readonly {
    readonly occurredAt: string;
    readonly reason: string;
    readonly type: string;
  }[];
  readonly id: string;
  readonly localOnly?: boolean;
  readonly pinned: boolean;
  readonly projectId?: string;
  readonly provenance: readonly string[];
  readonly scope: "user_private" | "workspace_private";
  readonly source: string;
  readonly status: string;
  readonly text: string;
  readonly updatedAt: string;
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly why: string;
}

export interface FounderMemoryConflictGroupView {
  readonly key: string;
  readonly records: readonly FounderMemoryView[];
}

export interface FounderSemanticIndexView {
  readonly backend: "local-semantic" | "ollama";
  readonly conversationVectors: number;
  readonly memoryVectors: number;
  readonly modelId: string;
}

export interface PendingSensitiveMemoryViewV1 {
  readonly category: MemoryCategory;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly messageHash: string;
  readonly pendingId: string;
  readonly projectId?: string;
  readonly reason: string;
  readonly scope: "user_private" | "workspace_private";
  readonly sourceConversationTitle?: string;
  readonly supersedeIds?: readonly string[];
  readonly text: string;
  readonly validTo?: string;
}

export interface MemoryExtractionMessageV1 {
  readonly classification: DataClassification;
  readonly conversationTitle?: string;
  readonly messageHash: string;
  readonly projectId?: string;
  readonly queuedAt?: number;
  readonly text: string;
}

/** The owner's own recent words waiting for the background memory pass. */
export interface MemoryExtractionBatchV1 {
  attempts?: number;
  readonly conversationId: string;
  readonly messages: MemoryExtractionMessageV1[];
  timer?: NodeJS.Timeout | undefined;
}

export interface MemoryNoticeEventV1 {
  readonly action?: "added" | "removed" | "updated";
  readonly conversationId?: string;
  readonly kind: "ask_sensitive" | "saved";
  readonly messageHash?: string;
  readonly pendingId?: string;
  readonly reason?: string;
  readonly recordId?: string;
  readonly supersededIds?: readonly string[];
  readonly text: string;
}

export interface MemoryUndoResponseV1 {
  readonly deletedId: string;
  readonly memoryState: FounderMemoryState;
  readonly restoredIds: readonly string[];
}

export interface MemoryRespondPendingResponseV1 {
  readonly memoryState: FounderMemoryState;
  readonly recordId?: string;
}

export interface FounderMemoryState {
  readonly automaticMemoryPreference: "off" | "on";
  readonly averageConfidence: number;
  readonly candidates: number;
  readonly conflicts: readonly FounderMemoryConflictGroupView[];
  readonly crossProjectRecall: boolean;
  readonly crossProjectRecallPromptPending?: boolean;
  readonly eventChainValid: boolean;
  readonly items: readonly FounderMemoryView[];
  readonly ownerProfileSummary?: string;
  readonly semanticIndex: FounderSemanticIndexView;
}

export interface FounderMemoryRememberInput {
  readonly category?: MemoryCategory;
  readonly localOnly?: boolean;
  readonly pinned?: boolean;
  readonly projectId?: string;
  readonly scope?: "user_private" | "workspace_private";
  readonly text: string;
}

export interface FounderMemoryEditInput {
  readonly localOnly?: boolean;
  readonly pinned?: boolean;
  readonly recordId: string;
  readonly scope?: "user_private" | "workspace_private";
  readonly text: string;
}

export interface FounderMemoryMarkdownExport {
  readonly count: number;
  readonly markdown: string;
}

export interface FounderMemoryMarkdownImportResult {
  readonly imported: number;
  readonly skipped: number;
  readonly updated: number;
}

export interface FounderAppearanceState {
  readonly preference: "dark" | "light" | "system";
}

export interface FounderWebResearchState {
  readonly configuredProfiles: readonly ResearchProviderKind[];
  readonly preference: WebResearchPreference;
}

export interface FounderActionView {
  readonly actionId: string;
  readonly destinationLabel: string;
  readonly expiresAt: string;
  readonly kind: string;
  readonly payloadHash: string;
  readonly preview: string;
  readonly previewHash: string;
  readonly revision: number;
  readonly requiresApproval: boolean;
  readonly riskTier: number;
  readonly status: string;
  readonly taskId: string;
  readonly updatedAt: string;
}

export interface FounderProviderState {
  readonly configured: boolean;
  readonly disabledProviders?: readonly string[];
  readonly endpoint: string;
  readonly model: string;
  readonly provider: string;
  readonly researchConfigured: boolean;
  readonly researchProfiles: readonly {
    readonly configured: boolean;
    readonly id: ResearchProviderKind;
    readonly provider: string;
  }[];
  readonly profiles: readonly {
    readonly configured: boolean;
    readonly configuredDefaultModel?: string;
    readonly disabled?: boolean;
    readonly endpoint: string;
    readonly guidance: FounderProviderGuidanceV1;
    readonly id: FounderRouteProviderId;
    readonly local: boolean;
    readonly model: string;
    readonly modelEntries?: readonly {
      readonly id: string;
      readonly isDefault?: boolean;
      readonly label: string;
      /** US dollars per million tokens, when the price is known. */
      readonly price?: { readonly input: number; readonly output: number };
      readonly tier?: ModelQualityTier;
    }[];
    /** Every model this route may carry, so one can be chosen. */
    readonly models: readonly string[];
    readonly modelsFetchedAt?: string;
    readonly provider: string;
    readonly requiresCredential: boolean;
  }[];
}

export interface FounderOrchestrationRoutesStateV1 {
  readonly models: readonly {
    readonly label: string;
    readonly model: string;
    readonly providerId: string;
    readonly tier: ModelQualityTier;
  }[];
  readonly routes: FounderStateModule.PersistedOrchestrationRoutesV1;
  /** Owner authorisation for orchestration on models with unknown pricing. */
  readonly allowUnknownPricedModels: boolean;
  /** Owner per-provider authorisation for orchestration on models with unknown pricing. */
  readonly allowUnknownPricedProviders: readonly string[];
  readonly concurrency: "auto" | number;
}

export interface FounderChatLimitsState {
  readonly ceilings: {
    readonly maxEstimatedCostUsdCents: number;
    readonly maxModelRounds: number;
    readonly maxToolCalls: number;
    readonly maxToolCallsPerRound: number;
  };
  readonly maxEstimatedCostUsdCents: number;
  readonly maxModelRounds: number;
  readonly maxToolCalls: number;
  readonly maxToolCallsPerRound: number;
}

export interface FounderConfidentialCloudAccessState {
  readonly allowedProviders: readonly ConfidentialOptInProviderId[];
  readonly providers: readonly {
    readonly allowed: boolean;
    readonly configured: boolean;
    readonly id: ConfidentialOptInProviderId;
    readonly provider: string;
  }[];
}

export interface FounderRuntimeEncryption {
  decryptString(buffer: Buffer): string;
  encryptString(plainText: string): Buffer;
  isEncryptionAvailable(): boolean;
}

export type FounderScheduledTaskEngineV1 = Pick<
  ScheduledTasksEngineV1,
  "getRunLogs" | "runScheduleNow"
>;

export interface FounderDesktopRuntimeCreateOptions {
  readonly createBoundedProviderAdapter?: typeof ModelFabricModule.createBoundedProviderAdapter;
  readonly createBraveAdapter?: typeof ResearchFabricModule.createBraveAdapter;
  readonly createCodeSandbox?: typeof createCodeSandbox;
  readonly createDuckDuckGoAdapter?: typeof ResearchFabricModule.createDuckDuckGoAdapter;
  readonly fetchPublicResearchSource?: typeof ResearchFabricModule.fetchPublicResearchSourceV1;
  readonly createLocalCliAdapter?: typeof ModelFabricModule.createLocalCliAdapter;
  readonly createNativeCliProviderAdapter?: typeof ModelFabricModule.createNativeCliProviderAdapter;
  readonly detectLocalClis?: () => Promise<
    readonly ModelFabricModule.LocalCliDetectionV1[]
  >;
  readonly discoverOllamaModels?: typeof ModelFabricModule.discoverOllamaModels;
  readonly documentWorkerGuest?: DocumentWorkerGuestRunner;
  readonly embedWithOllama?: typeof ModelFabricModule.embedWithOllama;
  readonly encryption?: FounderRuntimeEncryption;
  readonly grantedProjectRoot?: string;
  /** Tests only: the home folder chats search when opening a named project. */
  readonly localFolderHome?: string;
  readonly localMemoryInfo?: () => {
    readonly freeBytes: number;
    readonly totalBytes: number;
  };
  readonly modelCatalogueFetch?: ModelFabricModule.FetchCatalogueOptions["fetchImplementation"];
  readonly nativeCliSessionPool?: ModelFabricModule.NativeCliSessionPoolV1;
  readonly nativeCliSessionsEnabled?: boolean;
  readonly now?: () => number;
  readonly orchestratorAdapters?: {
    readonly parallel?: boolean;
    readonly planGoalSteps?: (
      input: TaskRuntimeModule.GoalPlanInputV1,
      signal?: AbortSignal,
    ) => Promise<TaskRuntimeModule.GoalPlanResultV1>;
    readonly runArchitect?: DesktopOrchestratorRunInputV1["runArchitect"];
    readonly runLocalWorker?: DesktopOrchestratorRunInputV1["runLocalWorker"];
    readonly runCloudEscalation?: DesktopOrchestratorRunInputV1["runCloudEscalation"];
    readonly runVerifier?: DesktopOrchestratorRunInputV1["runVerifier"];
    readonly runArchitectReview?: DesktopOrchestratorRunInputV1["runArchitectReview"];
    readonly verifierCommandRunner?: TrustedVerifierCommandRunnerV1;
    readonly maxSpendUsd?: number;
    readonly maxConsecutiveFailures?: number;
    readonly allowCloudEscalation?: boolean;
    readonly verificationCommands?: readonly string[];
    readonly verifierProtectedPaths?: readonly string[];
    readonly workerWritablePaths?: readonly string[];
    readonly estimatedArchitectSpendUsd?: number | null;
    readonly estimatedLocalWorkerSpendUsd?: number | null;
    readonly estimatedVerifierSpendUsd?: number | null;
    readonly estimatedCloudEscalationSpendUsd?: number | null;
    /** Owner authorisation for metered routes whose price is unknown. */
    readonly allowUnknownPricedRoutes?: boolean;
    /** Owner per-provider authorisation for metered routes whose price is unknown. */
    readonly allowUnknownPricedProviders?: readonly string[];
    /** Owner authorisation for non-interactive engines on unattended runs. */
    readonly allowUnattendedEngineWorkers?: boolean;
  };
  readonly orchestratorKeepAwake?: {
    acquire(goalRunId: string): void | Promise<void>;
    release(goalRunId: string): void | Promise<void>;
    releaseAll?(): void | Promise<void>;
  };
  readonly orchestratorWriteAheadAdapter?: TaskRuntimeModule.WriteAheadPersistenceAdapterV1;
  readonly orchestratorGoalRunAdapter?: TaskRuntimeModule.GoalRunPersistenceAdapterV1;
  readonly privateVault?: PrivateVaultService;
  readonly probeOllamaModelCapabilities?: typeof ModelFabricModule.probeOllamaModelCapabilities;
  readonly resolveSession?: () => AuthenticatedControlPlaneSessionV2;
  readonly scheduledTaskEngine?: FounderScheduledTaskEngineV1;
  readonly unloadOllamaModel?: typeof ModelFabricModule.unloadOllamaModel;
}

export type FounderChatModeV1 = "ask" | "build" | "orchestrate" | "plan";

export type FounderChatPrivacyModeV1 = "standard" | "incognito" | "vault";

export type FounderChatEngineIdV1 =
  | "auto"
  | "native"
  | "opencode"
  | "claude-cli"
  | "codex-cli"
  | "gemini-cli"
  | "antigravity-cli";

export interface FounderChatInput {
  readonly attachmentIds?: readonly string[];
  readonly budgetUsd?: number;
  readonly codeWorkspaceId?: string | null;
  readonly author?: FounderStateModule.PersistedRunAuthorV1;
  readonly chatMode?: "auto" | FounderChatModeV1;
  readonly conversationId?: string;
  readonly engineId?: FounderChatEngineIdV1;
  readonly ephemeralAttachments?: readonly CompanionEphemeralAttachmentBlockV1[];
  readonly excludeMemory?: boolean;
  readonly excludedFileIds?: readonly string[];
  readonly incognitoLocalOnly?: boolean;
  readonly intent?: FounderChatIntent;
  readonly modelId?: string;
  /** Quick or thorough; left out is normal. */
  readonly pace?: "quick" | "thorough";
  readonly privacyMode?: FounderChatPrivacyModeV1;
  readonly projectId?: string | null;
  readonly prompt: string;
  readonly routeId?:
    | "auto"
    | "auto:balanced"
    | "auto:custom"
    | "auto:economy"
    | "auto:local"
    | "auto:maximum"
    | FounderRouteProviderId;
  readonly researchProviderId?: "auto" | ResearchProviderKind;
  readonly runUntilComplete?: boolean;
  readonly sensitivity?: "confidential" | "internal" | "restricted";
  /** For Regenerate and Edit: how many questions back this one follows. */
  readonly turnsBack?: number;
}

export type ChatStartInput = FounderChatInput;

export interface ChatPreflightInput {
  readonly conversationId?: string;
  readonly excludeMemory?: boolean;
  readonly excludedFileIds?: readonly string[];
  readonly hasImages?: boolean;
  readonly incognitoLocalOnly?: boolean;
  readonly model?: string;
  readonly modelId?: string;
  readonly pastedImagesCount?: number;
  readonly privacyMode?: FounderChatPrivacyModeV1;
  readonly prompt?: string;
  readonly routeId?:
    | "auto"
    | "auto:balanced"
    | "auto:custom"
    | "auto:economy"
    | "auto:local"
    | "auto:maximum"
    | FounderRouteProviderId;
  readonly sensitivity?: "confidential" | "internal" | "restricted";
}

export interface FounderToolProgressV1 extends DesktopChatToolProgressV1 {
  readonly argsPreview?: string;
  /** Live detail for a running step, such as "12 of 48 tests". */
  readonly detail?: string;
  readonly durationMs?: number;
  readonly id?: string;
  readonly outputPreview?: string;
  readonly status?: FounderStateModule.PersistedToolStepStatusV1;
  readonly toolName?: string;
}

export type FounderMemoryEngine = ReturnType<
  FounderStateModule.FounderStateRepository["loadMemory"]
>;

export type FounderChatStreamEventV1 =
  | (Omit<DesktopChatStreamEventV2, "toolProgress" | "type"> & {
      readonly memorySaved?: readonly FounderStateModule.PersistedMemorySavedV1[];
      readonly memoryUsed?: readonly FounderStateModule.PersistedMemoryUsedV1[];
      readonly orchestration?: OrchestrationSummaryViewV1;
      readonly routeDecision?: TaskRouteDecisionV1;
      readonly toolProgress?: FounderToolProgressV1;
      readonly type: DesktopChatStreamEventV2["type"];
      /** A coding run stopped at a limit with a handoff; the app continues it. */
      readonly autoContinue?: boolean;
      /** The finished run's tokens and cost, on `chat.completed`. */
      readonly usage?: {
        readonly cacheCreationTokens?: number;
        readonly cacheReadTokens?: number;
        readonly completionTokens: number;
        readonly costUsd?: number;
        readonly model: string;
        readonly promptTokens: number;
        readonly provider: string;
      };
      readonly verificationReason?: string;
      readonly verificationStatus?: ChatRuntimeModule.ChatLoopVerificationStatusV1;
    })
  | {
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      readonly occurredAt: string;
      readonly orchestration: OrchestrationSummaryViewV1;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "orchestration.updated";
    }
  | {
      readonly content: string;
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.thinking_delta";
    }
  | {
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      /** What the model is writing before it can run: progress only. */
      readonly draft: {
        readonly characters: number;
        readonly toolName?: string;
      };
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.tool_draft";
    }
  | {
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      /** A checked photo or weather card, shown before the answer is done. */
      readonly card: string;
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.early_card";
    }
  | {
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      readonly memorySaved: readonly FounderStateModule.PersistedMemorySavedV1[];
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.memory_saved";
    }
  | {
      readonly contractVersion: DesktopChatStreamEventV2["contractVersion"];
      readonly conversationId: string;
      readonly memoryUsed: readonly FounderStateModule.PersistedMemoryUsedV1[];
      readonly occurredAt: string;
      readonly requestId: string;
      readonly sequence: number;
      readonly taskId: string;
      readonly type: "chat.memory_used";
    };

export interface FounderChatPreflightResultV1 {
  readonly activeFiles: readonly string[];
  readonly activeMemoriesCount: number;
  readonly activeProjectInstructionsCount: number;
  readonly activeProviderId?: string;
  readonly activeProviderLabel?: string;
  readonly classification?: DataClassification;
  readonly classificationReason?: string;
  readonly confidentialRouteBlocked?: boolean;
  readonly estimatedCostUsd?: number;
  readonly estimatedTokens: number;
  /** No subscription, key or local model is usable yet. */
  readonly noAiConnected?: true;
  readonly routeDisplayName?: string;
  readonly routeReason?: string;
  readonly supportsVision?: boolean;
  readonly warnings: readonly string[];
}

export interface FounderMonthlySpendAlertState {
  readonly thresholdUsdCents: number | null;
}

export interface FounderChatExecutionV1 {
  readonly attemptId: string;
  readonly conversationId: string;
  readonly inputClassification: DataClassification;
  readonly projectId?: string | null;
  readonly requestId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly taskId: string;
  readonly userEventDigest: string;
  readonly userEventId: string;
}

export interface FounderChatRetryPreparationV1 {
  readonly execution: FounderChatExecutionV1;
  readonly input: FounderChatInput & { readonly conversationId: string };
  readonly reconciledDocument?: FounderDocumentChatResult;
}

export interface FounderChatCheckpointV1 {
  readonly eventDigest: string;
  readonly partialText: string;
  readonly previousEventDigest: string;
  readonly sequence: number;
  readonly sourceLocators?: readonly SourceCitation[];
}

export interface FounderChatEvidenceSource {
  readonly citation: SourceCitation;
  readonly classification: DataClassification;
  readonly content: string;
  readonly score: number;
}

export interface FounderConversationView {
  readonly archived?: boolean;
  readonly codeWorkspaceId?: string | null;
  readonly googleWorkspaceIsolated?: boolean;
  readonly id: string;
  readonly projectId?: string | null;
  readonly messages: readonly {
    readonly content: string;
    readonly id?: string;
    /** An earlier version, since regenerated or edited. */
    readonly replaced?: true;
    readonly role: "assistant" | "user";
    readonly turnsBack?: number;
  }[];
  readonly pinned: boolean;
  readonly runs: readonly {
    readonly artifacts: readonly DesktopArtifactViewV1[];
    readonly assistantMessageId?: string;
    readonly attemptId: string;
    readonly author?: FounderStateModule.PersistedRunAuthorV1;
    readonly chatMode?: FounderChatModeV1;
    readonly citations: readonly {
      readonly classification: DataClassification;
      readonly locator: string;
      readonly sourceId?: string;
      readonly title: string;
    }[];
    readonly errorMessage?: string;
    readonly memorySaved?: readonly FounderStateModule.PersistedMemorySavedV1[];
    readonly memoryUsed?: readonly FounderStateModule.PersistedMemoryUsedV1[];
    readonly orchestration?: OrchestrationSummaryViewV1;
    readonly partialText: string;
    readonly partialTextTruncated: boolean;
    readonly route?: FounderStateModule.PersistedRunRouteV1;
    readonly routeDecision?: TaskRouteDecisionV1;
    readonly userEventId?: string;
    readonly userMessageId?: string;
    readonly runId: string;
    readonly safeErrorCode?: string;
    readonly thinking?: string;
    readonly toolSteps?: readonly FounderStateModule.PersistedToolStepV1[];
    readonly unavailableSourceCount: number;
    /** Which model answered and what it cost. */
    readonly usage?: RunUsageV1;
    readonly verificationReason?: string;
    readonly verificationStatus?: ChatRuntimeModule.ChatLoopVerificationStatusV1;
    readonly status:
      | "abandoned"
      | "active"
      | "completed"
      | "reconciliation_required"
      | "retryable";
  }[];
  readonly title: string;
  readonly updatedAt: string;
}

export interface FounderRestoredCitationV1 {
  readonly claim?: string;
  readonly classification: DataClassification;
  readonly locator: string;
  readonly sourceId?: string;
  readonly title: string;
}

export interface FounderDocumentChatResult {
  readonly artifactLocators: readonly ChatRunArtifactLocatorV1[];
  readonly artifacts: readonly DesktopArtifactViewV1[];
  readonly conversationId: string;
  readonly message: string;
}

/**
 * Electron-main owner for the founder-alpha local identity and canonical
 * MemoryEngine projection. Scope is never accepted from renderer input.
 */
/** How many models from one broker a single review will use. */
export const MAX_REVIEW_MODELS_PER_PROVIDER = 3;

/** Main-process-only binding; never project this object through IPC. */
export interface FounderDevelopmentModelBindingV1 {
  readonly adapter: ModelFabricModule.ProviderAdapter;
  readonly credentials: () => Promise<ModelFabricModule.ProviderCredentials>;
  readonly endpointPolicyDigest: string;
  readonly modelFamily: string;
  readonly profileId: string;
  readonly providerId: FounderProviderId;
}

/** How long a run's public-web tools stay usable (the session's ceiling). */
export const WEB_SESSION_MAX_MS = 120_000;

/** The catalogue is checked this often and refreshed this long before expiry. */
export const CATALOGUE_CHECK_MS = 20 * 60_000;

export const CATALOGUE_REFRESH_AHEAD_MS = 60 * 60_000;

/** Direct provider model lists are refreshed after this age, in the background. */
export const PROVIDER_MODELS_REFRESH_MS = 6 * 60 * 60_000;

export const OLLAMA_DISCOVERY_TTL_MS = 60_000;

export const OLLAMA_DISCOVERY_TIMEOUT_MS = 1_500;

/** How long a request waits for a catalogue refresh already in progress. */
export const CATALOGUE_WAIT_MS = 3_000;

/** How long a found (or missing) local embedding model is remembered. */
export const EMBEDDING_DISCOVERY_TTL_MS = 600_000;

export const SUBSCRIPTION_CLI_UNATTENDED_BLOCKED_ERROR =
  "Your ChatGPT or Gemini plan is not used while you are away unless you allow it. Allow it on the Automations screen, or add an API key or a model on this computer.";

/** Why no automation can run: a plan to allow, or only a Claude plan. */
export type AutomationsBlockedByV1 = "claude_only" | "plan_not_allowed";

/** Allowing plans cannot help here, so this must not suggest it. */
export const CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR =
  "Claude plans are never used in automations. Choose another model, or add an API key, a Teyrin plan or a model on this computer.";

/** What to say when a plan was refused because the owner is away. */
export function planBlockedWhileAwayMessage(providerId: unknown): string {
  return providerId === "claude-cli"
    ? CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR
    : SUBSCRIPTION_CLI_UNATTENDED_BLOCKED_ERROR;
}

export const HIGH_RISK_ALWAYS_ALLOW_SET = new Set<string>(
  HIGH_RISK_ALWAYS_ALLOW_TOOLS_V1,
);

export const SCHEDULED_DENY_WRITE_GATE: ToolWriteGateV1 = {
  async run() {
    return { status: "declined" };
  },
};

export const DATA_CLASSIFICATION_ORDER: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export const CODE_REMOTE_STATUS_TTL_MS = 2 * 60_000;

export const CODING_PROMPT_RE =
  /\b(?:code|codebase|repo(?:sitory)?|git|github|branch|commit|pull request|pr|diff|patch|review|audit|check for|inspect|explain|improve|optimi[sz]e|refactor|fix|bug|error|add|implement|change|update|test(?:s|ing)?|build|compile|lint|typecheck|debug|stack ?trace|up to date|architecture|function|class|module|component|script|terminal|shell|npm|pnpm|yarn|pytest|cargo|dockerfile|workspace|worktree|file|files|directory|folder|src\/|packages\/|apps\/)\b|\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|cs|cpp|c|h|json|yaml|yml|toml|sql|sh|css|html|md)\b/iu;

export const VALID_MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  "preference",
  "fact",
  "relationship",
  "decision",
  "procedure",
  "open_item",
];

export interface NativeCliApprovalBridgeContextV1 {
  readonly evaluateApprovalPolicy?: (
    request: ToolWriteRequestV1,
  ) => ToolApprovalPolicyEvaluationV1;
  readonly isApprovalDenied?: (request: ToolWriteRequestV1) => boolean;
  readonly projectId?: string;
  readonly workspaceId?: string;
  readonly worktreePath?: string;
}

export const EXTENDED_CHAT_RUN_METADATA_TABLE = "chat.run.metadata.v1";

export interface PersistedExtendedChatRunMetadataV1 {
  readonly chatMode?: FounderChatModeV1;
  readonly errorMessage?: string;
  readonly orchestration?: OrchestrationSummaryViewV1;
  readonly researchProviderId?: "auto" | ResearchProviderKind;
  readonly routeDecision?: TaskRouteDecisionV1;
  readonly supersededArtifactIds?: readonly string[];
  readonly verificationReason?: string;
  readonly verificationStatus?: ChatRuntimeModule.ChatLoopVerificationStatusV1;
}

export const VALID_ORCHESTRATION_STAGES = new Set<OrchestrationStageViewV1>([
  "architecting",
  "preparing_worktree",
  "implementing",
  "verifying",
  "repairing",
  "escalating",
  "awaiting_merge_approval",
  "merging",
  "completed",
  "needs_verification",
  "needs_reconciliation",
  "paused",
  "failed",
  "cancelled",
]);

export const LOCAL_ONLY_MEMORY_TABLE = "memory.local_only.v1";

export const LOCAL_ONLY_MEMORY_RESOURCE_ID = "local_only_ids";

export const MEMORY_RELEVANCE_SEMANTIC_THRESHOLD = 0.28;

export const HOUSE_ANSWER_STYLE_SYSTEM_GUIDANCE_V1 = [
  "Answer style: Lead with the direct answer first, then provide supporting details.",
  "Use headings only for longer, multi-part answers and tables only when comparison is the point.",
  "Use remembered facts about the person only when they change the answer, and then mention them naturally in a few words. Do not add a separate personal section or 'What this means for you' line, and never bring up personal facts the question did not call for.",
  "Never add a separate 'Sources' list at the bottom of a reply (Teyrin renders inline citation pills and a Sources bar automatically), and never emit raw HTML tags such as <br>.",
  "When a short follow-up corrects an earlier word or typo (for example 'I meant X', 'soz I meant X', 'sorry, X', or 'no, A or B'), substitute the mistaken or closest-sounding word (not the main subject), drop the discarded mistaken subject completely (never drag it back into the summary or verdict), and answer the corrected 'A over B' / 'A or B' comparison directly head-to-head with clear trade-offs and when to pick one over the other.",
  "Never output placeholder citation tags.",
].join(" ");

export const MEMORY_STOPWORDS = new Set<string>([
  "about",
  "after",
  "also",
  "always",
  "and",
  "are",
  "been",
  "before",
  "being",
  "between",
  "both",
  "can",
  "could",
  "does",
  "doing",
  "for",
  "from",
  "have",
  "here",
  "how",
  "into",
  "its",
  "just",
  "like",
  "live",
  "make",
  "many",
  "more",
  "most",
  "much",
  "must",
  "name",
  "need",
  "not",
  "now",
  "only",
  "other",
  "our",
  "out",
  "over",
  "person",
  "prefer",
  "please",
  "should",
  "some",
  "such",
  "tell",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "use",
  "used",
  "using",
  "very",
  "want",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "work",
  "would",
  "you",
  "your",
]);

export const EXPLICIT_PROFILE_QUERY_RE =
  /\b(about\s+me|who\s+am\s+i|my\s+profile|what\s+do\s+you\s+(?:know|remember)\s+about\s+me|what(?:'s|\s+is)\s+my\s+name)\b/iu;

export const PERSONAL_LOCATION_QUERY_RE =
  /\b(where\s+(?:do\s+)?i\s+live|near\s+me|my\s+(?:town|city|area|region|location|address|home)|local\s+(?:weather|forecast|restaurants?|pubs?|shops?|gyms?|events?|trains?))\b/iu;

export const COMMUNICATION_STYLE_PREFERENCE_RE =
  /\b(spelling|uk\s+english|british\s+english|us\s+english|date\s+format|dd\/mm\/yyyy|mm\/dd\/yyyy|metric|celsius|concise|brief|bullet\s+points?|plain\s+english|tone|verbosity)\b/iu;

export type BrowserPlaceV1 = "chrome" | "pane" | "window";

/** What the runtime needs of the link to the owner's own Chrome. */
export interface ChromeAccessV1 {
  allowSite(url: string): void;
  connect(): Promise<CdpHostV1>;
  setWanted(wanted: boolean): Promise<void>;
  siteAllowed(url: string): boolean;
}

/** What the runtime needs of the browser inside Teyrin's window. */
export interface BrowserPaneAccessV1 {
  readonly available: boolean;
  clear(): Promise<void>;
  connect(): CdpHostV1;
}

export interface FounderRuntimeState {
  founderState: FounderStateModule.FounderStateRepository;
  localState: LocalStateStore;
  session: AuthenticatedControlPlaneSessionV2;
  resolveSession?: () => AuthenticatedControlPlaneSessionV2;
  secureDirectory: string;
  encryption: FounderRuntimeEncryption;
  modelCatalogueFetch?: ModelFabricModule.FetchCatalogueOptions["fetchImplementation"];
  AgentHookRegistryV1: typeof ChatRuntimeModule.AgentHookRegistryV1;
  createCodingCompletionStopHookV1: typeof ChatRuntimeModule.createCodingCompletionStopHookV1;
  DesktopChatRuntime: typeof ChatRuntimeModule.DesktopChatRuntime;
  ChatLoopRunStoreV1: typeof ChatRuntimeModule.ChatLoopRunStoreV1;
  createSubagentToolsV1: typeof ChatRuntimeModule.createSubagentToolsV1;
  PublicEvidenceReceiptStoreV1: typeof ChatRuntimeModule.PublicEvidenceReceiptStoreV1;
  verifiedPublicChatLoopSourcesForParentV1: typeof ChatRuntimeModule.verifiedPublicChatLoopSourcesForParentV1;
  createBoundedProviderAdapter: typeof ModelFabricModule.createBoundedProviderAdapter;
  createCodeSandbox: typeof createCodeSandbox;
  createLocalCliAdapter: typeof ModelFabricModule.createLocalCliAdapter;
  createNativeCliProviderAdapter: typeof ModelFabricModule.createNativeCliProviderAdapter;
  assertNativeCliSessionPolicy: typeof ModelFabricModule.assertNativeCliSessionPolicy;
  nativeSessionProtocolFor: typeof ModelFabricModule.nativeSessionProtocolFor;
  nativeCliSessionPool: ModelFabricModule.NativeCliSessionPoolV1;
  nativeCliSessionsEnabled: boolean;
  formatModelRequestAsCliPrompt: typeof ModelFabricModule.formatModelRequestAsCliPrompt;
  sanitizeCliAssistantText: typeof ModelFabricModule.sanitizeCliAssistantText;
  localCliDetector: LocalCliDetectorCache;
  discoverOllamaModels: typeof ModelFabricModule.discoverOllamaModels;
  probeOllamaModelCapabilities: typeof ModelFabricModule.probeOllamaModelCapabilities;
  supportsNativeToolCalling: typeof ModelFabricModule.supportsNativeToolCalling;
  resolveSafeLocalContextTokens: typeof ModelFabricModule.resolveSafeLocalContextTokens;
  parseModelParameterBillions: typeof ModelFabricModule.parseModelParameterBillions;
  resolveLoopbackOllamaOrigin: typeof ModelFabricModule.resolveLoopbackOllamaOrigin;
  validateExternalStoragePath: typeof ModelFabricModule.validateExternalStoragePath;
  unloadOllamaModel: typeof ModelFabricModule.unloadOllamaModel;
  ToolCallStreamFilter: typeof ModelFabricModule.ToolCallStreamFilter;
  usesCustomOllamaProbe: boolean;
  createBraveAdapter: typeof ResearchFabricModule.createBraveAdapter;
  createDuckDuckGoAdapter: typeof ResearchFabricModule.createDuckDuckGoAdapter;
  createPerplexityAdapter: typeof ResearchFabricModule.createPerplexityAdapter;
  createTavilyAdapter: typeof ResearchFabricModule.createTavilyAdapter;
  createFirecrawlAdapter: typeof ResearchFabricModule.createFirecrawlAdapter;
  createOpenRouterResearchAdapter: typeof ResearchFabricModule.createOpenRouterResearchAdapter;
  fetchPublicResearchSource: typeof ResearchFabricModule.fetchPublicResearchSourceV1;
  researchCache: ResearchFabricModule.ResearchEvidenceCache;
  actions: ActionsModule.TrustedActionRepositoryV1;
  workspaceEpoch: number;
  TransactionalTaskEventStoreV2: typeof TaskRuntimeModule.TransactionalTaskEventStoreV2;
  documentRuntime: DesktopDocumentRuntime;
  workspaceFileRuntime: DesktopWorkspaceFileRuntime;
  mcp: Promise<McpHub> | undefined;
  deployCredentialsInstance: DeployCredentials | undefined;
  personalMailStoreInstance: PersonalMailStore | undefined;
  projectSettingsStoreInstance: ProjectSettingsStore | undefined;
  personalCalendarStoreInstance: PersonalCalendarStore | undefined;
  skillLearningInstance?: SkillLearningService;
  followUpLedgerInstance?: FollowUpLedgerService;
  browserControlManagerInstance: BrowserControlManager | undefined;
  /** The browser inside Teyrin's window, when there is a window. */
  browserPane: BrowserPaneAccessV1 | undefined;
  /** The owner's own Chrome, through Teyrin's extension. */
  chromeAccess: ChromeAccessV1 | undefined;
  planModels: PlanModelAccessV1 | undefined;
  browserControlListeners: Set<(state: BrowserControlStateV1) => void>;
  computerControlManagerInstance: ComputerControlManagerV1 | undefined;
  computerControlListeners: Set<(state: ComputerControlStateV1) => void>;
  localResources: LocalResourceManagerV1;
  localResourcesSettingsPath: string;
  userDataDirectory: string;
  code: CodeWorkspaces | undefined;
  hostGit: HostGit | undefined;
  codeTerminal: CodeTerminalManager | undefined;
  codeTerminalUnsubscribe: (() => void) | undefined;
  codeTerminalStatusUnsubscribe: (() => void) | undefined;
  activeCodeWorkspace: string | undefined;
  projectId: string | undefined;
  resolveProjectContext?: (projectId?: string | null) => FounderRuntimeContext;
  codeListeners: Set<(workspaceId: string) => void>;
  codeProgressListeners: Set<(event: CodeProgressEventV1) => void>;
  codeToolchainCache: Map<string, ToolchainReportV1>;
  codeRemoteStatusCache: Map<
    string,
    { readonly at: number; readonly status: CodeRemoteStatusV1 }
  >;
  codeRemoteStatusInflight: Map<string, Promise<CodeRemoteStatusV1>>;
  codingConversations: Set<string>;
  codeGitHubTokenProvider:
    | (<T>(
        operation: (token: string) => Promise<T>,
        signal?: AbortSignal,
      ) => Promise<T>)
    | undefined;
  codeTerminalListeners: Set<
    (event: TerminalEventV1 | TerminalStatusEventV1) => void
  >;
  activeChatRuntimes: Map<string, ChatRuntimeModule.DesktopChatRuntime>;
  activeOrchestrationSteers?: Map<string, ActiveOrchestrationSteerChannelV1>;
  /** Steering notes a finished run never used, by run id (taken once). */
  unusedSteeringNotes?: Map<string, readonly string[]>;
  /** Callbacks waiting for a run's cleanup, by run id. */
  chatRunCleanupWaiters?: Map<string, (() => void)[]>;
  activeConversationRuns: Map<string, number>;
  now: () => number;
  routeCooldowns: Map<string, number>;
  scheduledTaskEngine?: FounderScheduledTaskEngineV1;
  /** Creates a scheduled task; attached by main once automations start. */
  scheduleCreator?: (request: JsonObject) => Promise<{
    readonly name: string;
    readonly nextRunAt?: string;
  }>;
  privateVault?: PrivateVaultService;
  incognitoSessions: IncognitoSessionStore;
  ephemeralGoogleWorkspaceConversations?: Set<string>;
  ephemeralExecutions: Map<
    string,
    {
      readonly attemptId: string;
      readonly conversationId: string;
      readonly inputClassification: DataClassification;
      readonly privacyMode: "incognito" | "vault";
      readonly prompt: string;
      readonly requestId: string;
      readonly runId: string;
      status: "active" | "cancelled" | "completed" | "failed";
      readonly streamId: string;
      readonly taskId: string;
      readonly userEventDigest: string;
      readonly userEventId: string;
    }
  >;
  documentAuthoring: DocumentAuthoring;
  usageLog: UsageLog;
  modelScorecard: ModelScorecardStoreV1;
  shadowRouteLog: AutoShadowLogV1;
  orchestratorRuntime: DesktopOrchestratorRuntimeV1;
  orchestratorAdapters?: FounderDesktopRuntimeCreateOptions["orchestratorAdapters"];
  lastCodingRoute:
    | {
        readonly modelId: string;
        readonly modelLabel?: string;
        readonly providerId: string;
        readonly taskKind: string;
      }
    | undefined;
  contextEngine: typeof ContextEngineModule;
  conversationMemory: ConversationMemoryService;
  localEmbedder: LocalSemanticEmbedder;
  grantedProjectRoot?: string;
  localFolderHome?: string;
  pendingRunMemorySaved: Map<
    string,
    readonly FounderStateModule.PersistedMemorySavedV1[]
  >;
  pendingSensitiveMemories: Map<string, PendingSensitiveMemoryViewV1>;
  memoryExtractionBatches: Map<string, MemoryExtractionBatchV1>;
  /** Batches a model is looking at now; removing one cancels its result. */
  memoryExtractionInFlight: Set<MemoryExtractionBatchV1>;
  /** When the owner last undid or declined a fact or message, by fingerprint. */
  memoryDeclinedAt: Map<string, number>;
  onMemoryNotice?: (notice: MemoryNoticeEventV1) => void;
  onMemorySynced?: (changedIds: readonly string[]) => void;
  resolveProjectName?: (projectId: string) => string | undefined;
  modelCatalogue: ModelCatalogueStore | undefined;
  externalRoutingPriors?: ExternalRoutingPriorsStoreV1 | undefined;
  openRouterCatalogueRefresh: Promise<void> | undefined;
  directProviderModelsRefresh: Promise<void> | undefined;
  catalogueTimer: NodeJS.Timeout | undefined;
  /** Set once close() / dispose() begins so background refreshes never touch closed SQLite or files. */
  closed?: boolean;
  shutdownController?: AbortController;
  /** Periodic removal of idle orchestration worktrees. */
  worktreeSweepTimer?: NodeJS.Timeout | undefined;
  ollamaDiscovery:
    | { readonly at: number; readonly value?: FounderProviderDefinition }
    | undefined;
  /** Short-lived cache of currently loaded Ollama models from loopback `/api/ps`. */
  ollamaLoadedModelsCache?:
    { readonly at: number; readonly models: ReadonlySet<string> } | undefined;
  /** Model file sizes from the last Ollama discovery, keyed by model name. */
  ollamaModelSizes?: ReadonlyMap<string, number>;
  /**
   * The model that last answered each conversation under Auto, so later
   * turns keep the same voice unless the work moves to the other lane.
   */
  conversationRoutes?: Map<
    string,
    {
      readonly providerId: string;
      readonly model: string;
      readonly heavyLane: boolean;
    }
  >;
  localModelsDiscoveryCache:
    | {
        readonly at: number;
        readonly value: ModelFabricModule.LocalModelsDiscoveryResultV1;
      }
    | undefined;
  usesCustomOllamaDiscovery: boolean;
}

export interface FounderRuntimeContext {
  readonly state: FounderRuntimeState;
  readonly runtime: FounderDesktopRuntime;
}

export type FounderStreamChatOptions = {
  readonly allowAutomaticWebSearch?: boolean;
  readonly confirmWebQuery?: (
    confirmation: WebResearchQueryConfirmationV1,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly execution?: FounderChatExecutionV1;
  readonly maxCostUsdCentsPerRun?: number;
  readonly nativeCliSession?: boolean;
  readonly onRunStarted?: (runId: string) => void;
  readonly onRunUsage?: (usage: ChatRuntimeModule.ChatLoopRunUsageV1) => void;
  readonly onThinkingDelta?: (delta: string) => void;
  readonly onUsage?: (estimatedCostUsdCents: number) => void;
  readonly scheduledReadOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly unattended?: boolean;
  /** Main-owned tools added to this run, such as the repository review. */
  readonly tools?: readonly ChatRuntimeModule.TrustedChatToolV1[];
  /** Connected services offered as tools, and how a write is approved. */
  readonly services?: ConnectedServicesV1;
  readonly approveWrite?: ToolApproverV1;
  readonly evaluateApprovalPolicy?: (
    request: ToolWriteRequestV1,
  ) => ToolApprovalPolicyEvaluationV1;
  readonly isApprovalDenied?: (request: ToolWriteRequestV1) => boolean;
};

export interface OrchestrationSteeringEntryV1 {
  readonly classification: DataClassification;
  readonly note: string;
  readonly queuedAt: string;
}

export interface ActiveOrchestrationSteerChannelV1 {
  readonly workPackageId: string;
  readonly goalRunId?: string;
  readonly queue: OrchestrationSteeringEntryV1[];
  steeringCount: number;
  lastSteeringNote?: string;
  onSteerQueued?: (info: {
    readonly steeringCount: number;
    readonly lastSteeringNote: string;
  }) => void;
}

export interface ChatTurnMutableState {
  /** Everything last sent to the model, to check details against. */
  seenMessages?: readonly CanonicalMessage[];
  estimatedCostUsdCents: number;
  googleWorkspaceIsolated?: boolean;
  hasSeenUntrustedToolOutput: boolean;
  observedClassification: DataClassification;
  resolvedProvider: RuntimeProviderDefinition | undefined;
}
