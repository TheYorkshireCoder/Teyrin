import { createHash } from "node:crypto";

import {
  BoundedDesktopChatLoopV1,
  type BoundedChatLoopContextMessageV1,
  type BoundedChatLoopRouteV1,
  type BoundedChatLoopStreamOptionsV1,
  type ChatLoopBudgetWrapUpV1,
  type ChatLoopCompletionResultV1,
  type ChatLoopPolicyV1,
  type ChatLoopRunUsageV1,
  type ChatLoopVerificationStatusV1,
  type MidLoopCompactionFnV1,
  type ParentChatExecutionV1,
  type RouteResolutionOptionsV1,
  type ToolImageDescriberFnV1,
} from "./chat-loop.js";
import type { AgentHookRegistryV1 } from "./hooks.js";
export {
  PublicEvidenceReceiptStoreV1,
  assertPublicEvidenceReceiptChainV1,
  verifiedPublicChatLoopSourcesForParentV1,
  type RecordPublicEvidenceReceiptInputV1,
  type VerifiedPublicChatLoopSourceV1,
  type VerifyPublicEvidenceReceiptInputV1,
} from "./public-evidence-receipt.js";

import { type ConversationRecallV1 } from "./conversation-context.js";
export {
  checkpointContent,
  type ConversationRecallV1,
} from "./conversation-context.js";
import {
  DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
  MEMORY_CONTRACT_VERSION,
  assertAuthenticatedDesktopChatRequestV2,
  assertDesktopChatStreamEventV2,
  type AuthenticatedDesktopChatRequestV2,
  type DataClassification,
  type DesktopChatStreamEventV2,
  type ModelEvent,
  type ModelRequirements,
  type ModelRequest,
  type ModelUsage,
} from "@teyrin/contracts";
import type { FounderStateRepository } from "@teyrin/founder-state";
import {
  MEMORY_EXTRACTION_SYSTEM_PROMPT_V1,
  buildMemoryExtractionUserPromptV1,
  classifyMemorySavePolicyV1,
  compareMemoryTextsV1,
  containsNeverSaveContentV1,
  explicitRememberTextV1,
  findMemorySourceMessageV1,
  isMemoryFactUsedInReplyV1,
  isThrowawayMemoryTextV1,
  memoryFactFingerprintV1,
  selectFactsForExtractionV1,
  formatShortMemoryUsedLabelV1,
  parseMemoryExtractionResponseV1,
  resolveTemporalExpiryV1,
  type MemoryEngine,
} from "@teyrin/memory";
export {
  MEMORY_EXTRACTION_SYSTEM_PROMPT_V1,
  buildMemoryExtractionUserPromptV1,
  classifyMemorySavePolicyV1,
  compareMemoryTextsV1,
  containsNeverSaveContentV1,
  explicitRememberTextV1,
  findMemorySourceMessageV1,
  isMemoryFactUsedInReplyV1,
  isThrowawayMemoryTextV1,
  memoryFactFingerprintV1,
  selectFactsForExtractionV1,
  formatShortMemoryUsedLabelV1,
  parseMemoryExtractionResponseV1,
  resolveTemporalExpiryV1,
};
import type { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

export interface DesktopMemoryUsedV1 {
  readonly pinned?: boolean;
  readonly projectId?: string;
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

export interface ChatProviderFabric {
  stream(
    request: ModelRequest,
    options?: {
      readonly maxCompletionTokens?: number;
      readonly maxPromptTokens?: number;
      readonly maxWallClockMs?: number;
      readonly route?: ResolvedModelRoute;
      readonly signal?: AbortSignal;
    },
  ): AsyncIterable<ModelEvent>;
}

export type ResolvedModelRoute = BoundedChatLoopRouteV1;

export interface DesktopChatRuntimeOptions {
  /**
   * Main-owned loop policy: the tools on offer, limits and run store.
   * Renderer, model and provider input cannot create or mutate it.
   */
  readonly chatLoopPolicy: ChatLoopPolicyV1;
  /** Optional main-owned classifier for queued mid-run user steering notes (F01). */
  readonly classifySteeringNote?: (note: string) => DataClassification;
  /** Optional mid-loop summarizer invoked when stale tool-output pruning alone stays above budget. */
  readonly compactMidLoop?: MidLoopCompactionFnV1;
  /** Describes screenshots for model routes that cannot read images. */
  readonly describeToolImages?: ToolImageDescriberFnV1;
  /** Optional dense semantic embedder wired into MemoryEngine retrieval. */
  readonly embedMemoryText?: (
    text: string,
  ) => Promise<readonly number[] | Float32Array | undefined>;
  readonly estimateCostUsdCents?: (
    route: ResolvedModelRoute,
    usage: ModelUsage,
  ) => number;
  /** When true, omits long-term saved memories from this chat run's prompt context. */
  readonly excludeMemory?: boolean;
  /**
   * Prompt budget, sized by main from the selected model's context window.
   * Defaults to the budget for an unknown window.
   */
  readonly contextBudgetTokens?: number;
  readonly founderState: FounderStateRepository;
  /** Optional main-owned lifecycle hook registry (PreToolUse, PostToolUse, Stop). */
  readonly hooks?: AgentHookRegistryV1;
  /** Extra lower-trust context main compiled, such as attached files. */
  readonly initialContext?: readonly BoundedChatLoopContextMessageV1[];
  /** Optional loader that hydrates cached memory vectors before retrieval. */
  readonly loadMemoryWithEmbeddings?: () =>
    Promise<MemoryEngine> | MemoryEngine;
  /** Optional callback receiving completion status & verification metadata for the run. */
  readonly onCompletion?: (result: ChatLoopCompletionResultV1) => void;
  /** Optional callback receiving memories injected into this turn for inline transparency. */
  readonly onMemoryUsed?: (used: readonly DesktopMemoryUsedV1[]) => void;
  readonly onThinkingDelta?: (delta: string) => void;
  readonly onRunUsage?: (usage: ChatLoopRunUsageV1) => void;
  readonly parentExecution?: ParentChatExecutionV1;
  /** Active project identifier for scoping workspace_private memories. */
  readonly projectId?: string;
  /** Optional resolver turning a projectId into a human-readable project name. */
  readonly resolveProjectName?: (projectId: string) => string | undefined;
  readonly providerFabric: ChatProviderFabric;
  readonly recall?: ConversationRecallV1;
  /**
   * Main-owned route selection after the request's data has been classified.
   * It must not read a provider credential.
   */
  readonly resolveModelRoute: (
    requirements: ModelRequirements,
    options?: RouteResolutionOptionsV1,
  ) => ResolvedModelRoute | Promise<ResolvedModelRoute>;
  /** Optional abort-aware sleep hook (defaults to real timers; injectable in tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly taskEvents: TransactionalTaskEventStoreV2;
  readonly now?: () => Date;
}

/** Remembered facts offered with each request. */
const MEMORY_CONTEXT_LIMIT = 10;
const MAX_QUEUED_STEERING_NOTES = 32;
const MAX_STEERING_NOTE_CHARS = 16_384;

/**
 * The sole desktop chat orchestration path: every request runs through the
 * bounded tool loop, and the model decides which offered tools to use.
 * Renderer input is scope-free; authenticated control-plane identity
 * determines all task, memory, conversation and persistence scope.
 */
export class DesktopChatRuntime {
  readonly #now: () => Date;
  readonly #activeSteeringQueues = new Map<string, string[]>();
  #unusedSteeringNotes: string[] = [];
  #lastAssistantEventId: string | undefined;
  #lastCompletionResult: ChatLoopCompletionResultV1 | undefined;
  #lastRunUsage: ChatLoopRunUsageV1 | undefined;

  public constructor(private readonly options: DesktopChatRuntimeOptions) {
    this.#now = options.now ?? (() => new Date());
  }

  public get lastAssistantEventId(): string | undefined {
    return this.#lastAssistantEventId;
  }

  public get lastCompletionResult(): ChatLoopCompletionResultV1 | undefined {
    return this.#lastCompletionResult;
  }

  public get lastRunUsage(): ChatLoopRunUsageV1 | undefined {
    return this.#lastRunUsage;
  }

  public get lastBudgetWrapUp(): ChatLoopBudgetWrapUpV1 | undefined {
    return this.#lastCompletionResult?.budgetWrapUp;
  }

  public get lastVerificationReason(): string | undefined {
    return this.#lastCompletionResult?.verificationReason;
  }

  public get lastVerificationStatus():
    ChatLoopVerificationStatusV1 | undefined {
    return this.#lastCompletionResult?.verificationStatus;
  }

  /**
   * Queues a user course-correction note for an active run. The note is
   * injected cleanly as a role="user" message between loop rounds without
   * cancelling or restarting the run. Returns false when no matching run is active.
   */
  public steerRun(runId: string, note: string): boolean {
    if (typeof runId !== "string" || typeof note !== "string") return false;
    const key = runId.trim();
    const trimmed = note.trim();
    if (key.length === 0 || trimmed.length === 0) return false;
    const queue = this.#activeSteeringQueues.get(key);
    if (!queue) return false;
    if (queue.length >= MAX_QUEUED_STEERING_NOTES) return false;
    queue.push(trimmed.slice(0, MAX_STEERING_NOTE_CHARS));
    return true;
  }

  /**
   * Returns, once, the steering notes the last run finished without using.
   * A plain reply has no later round to apply them to, so the caller can send
   * them as the next message instead of dropping them.
   */
  public takeUnusedSteeringNotes(): readonly string[] {
    const notes = this.#unusedSteeringNotes;
    this.#unusedSteeringNotes = [];
    return notes;
  }

  public async *stream(
    input: AuthenticatedDesktopChatRequestV2,
    options?: BoundedChatLoopStreamOptionsV1,
  ): AsyncGenerator<DesktopChatStreamEventV2> {
    assertAuthenticatedDesktopChatRequestV2(input);
    if (Date.parse(input.session.expiresAt) <= this.#now().getTime()) {
      throw new TypeError("Desktop chat session has expired.");
    }
    const memoryContext =
      this.options.excludeMemory === true
        ? []
        : await this.#memoryContext(input);
    const loop = this.#boundedLoop([
      ...memoryContext,
      ...(this.options.initialContext ?? []),
    ]);
    const steeringQueue: string[] = [];
    const registeredKeys: string[] = [];
    const registerKey = (key: string | undefined) => {
      if (!key || registeredKeys.includes(key)) return;
      registeredKeys.push(key);
      this.#activeSteeringQueues.set(key, steeringQueue);
    };
    registerKey(this.options.parentExecution?.runId);
    const streamOptions: BoundedChatLoopStreamOptionsV1 = {
      ...options,
      consumeSteeringNotes: () => {
        const queued = steeringQueue.splice(0, steeringQueue.length);
        const external = options?.consumeSteeringNotes?.() ?? [];
        return external.length > 0 ? [...queued, ...external] : queued;
      },
      onCompletion: (result) => {
        this.#lastCompletionResult = result;
        this.#lastAssistantEventId = result.assistantEventId;
        this.#lastRunUsage = result.usage;
        options?.onCompletion?.(result);
        if (
          this.options.onCompletion &&
          this.options.onCompletion !== options?.onCompletion
        ) {
          this.options.onCompletion(result);
        }
      },
      onRunStarted: (runId) => {
        registerKey(runId);
        options?.onRunStarted?.(runId);
      },
    };
    this.#lastCompletionResult = undefined;
    try {
      yield* loop.stream(input, streamOptions);
    } finally {
      for (const key of registeredKeys) {
        if (this.#activeSteeringQueues.get(key) === steeringQueue) {
          this.#activeSteeringQueues.delete(key);
        }
      }
      this.#unusedSteeringNotes = steeringQueue.splice(0, steeringQueue.length);
      this.#lastAssistantEventId = loop.lastAssistantEventId;
      this.#lastCompletionResult = loop.lastCompletionResult;
      this.#lastRunUsage = loop.lastRunUsage;
    }
  }

  /** Main-only explicit recovery; ordinary renderer IPC cannot reach this. */
  public async *resumeBoundedLoop(
    session: AuthenticatedDesktopChatRequestV2["session"],
    runId: string,
    options?: BoundedChatLoopStreamOptionsV1,
  ): AsyncGenerator<DesktopChatStreamEventV2> {
    const loop = this.#boundedLoop(this.options.initialContext ?? []);
    const steeringQueue: string[] = [];
    const registeredKeys: string[] = [];
    const registerKey = (key: string | undefined) => {
      if (!key || registeredKeys.includes(key)) return;
      registeredKeys.push(key);
      this.#activeSteeringQueues.set(key, steeringQueue);
    };
    registerKey(runId);
    registerKey(this.options.parentExecution?.runId);
    const streamOptions: BoundedChatLoopStreamOptionsV1 = {
      ...options,
      consumeSteeringNotes: () => {
        const queued = steeringQueue.splice(0, steeringQueue.length);
        const external = options?.consumeSteeringNotes?.() ?? [];
        return external.length > 0 ? [...queued, ...external] : queued;
      },
      onCompletion: (result) => {
        this.#lastCompletionResult = result;
        this.#lastAssistantEventId = result.assistantEventId;
        this.#lastRunUsage = result.usage;
        options?.onCompletion?.(result);
        if (
          this.options.onCompletion &&
          this.options.onCompletion !== options?.onCompletion
        ) {
          this.options.onCompletion(result);
        }
      },
      onRunStarted: (startedId) => {
        registerKey(startedId);
        options?.onRunStarted?.(startedId);
      },
    };
    this.#lastCompletionResult = undefined;
    try {
      yield* loop.resume(session, runId, streamOptions);
    } finally {
      for (const key of registeredKeys) {
        if (this.#activeSteeringQueues.get(key) === steeringQueue) {
          this.#activeSteeringQueues.delete(key);
        }
      }
      this.#unusedSteeringNotes = steeringQueue.splice(0, steeringQueue.length);
      this.#lastAssistantEventId = loop.lastAssistantEventId;
      this.#lastCompletionResult = loop.lastCompletionResult;
      this.#lastRunUsage = loop.lastRunUsage;
    }
  }

  /**
   * Remembered facts relevant to the prompt, combining:
   * - Tier 1 Core Owner Profile Card (pinned & high-confidence core facts)
   * - Hybrid semantic + BM25 turn retrieval via `MemoryEngine.contextPackageSemantic()`
   *
   * Labelled explicitly as describing the person so the assistant never adopts
   * the owner's identity or location as its own.
   */
  async #memoryContext(
    input: AuthenticatedDesktopChatRequestV2,
  ): Promise<readonly BoundedChatLoopContextMessageV1[]> {
    const memory = this.options.loadMemoryWithEmbeddings
      ? await this.options.loadMemoryWithEmbeddings()
      : this.options.founderState.loadMemory();
    const asOf = this.#now().toISOString();
    const access = {
      ...(this.options.projectId ? { projectId: this.options.projectId } : {}),
      sessionId: input.session.sessionId,
      teamIds: [] as readonly string[],
      ...input.session.scope,
    };
    const allowCrossProjectProjectFacts =
      this.options.founderState.loadCrossProjectRecallPreference();
    const query = {
      access,
      ...(allowCrossProjectProjectFacts
        ? { allowCrossProjectProjectFacts: true }
        : {}),
      asOf,
      contractVersion: MEMORY_CONTRACT_VERSION,
      limit: MEMORY_CONTEXT_LIMIT,
      maxSensitivity: "restricted" as const,
      purpose: "assistant_context" as const,
      query: input.request.prompt,
    };

    if (this.options.embedMemoryText) {
      await memory.indexEmbeddings({
        access,
        embedText: this.options.embedMemoryText,
      });
    }
    const memoryPackage = this.options.embedMemoryText
      ? await memory.contextPackageSemantic(query, {
          embedText: this.options.embedMemoryText,
        })
      : memory.contextPackage(query);

    const messages: BoundedChatLoopContextMessageV1[] = [];
    const seen = new Set<string>();
    const usedTelemetry: DesktopMemoryUsedV1[] = [];

    const toUsedTelemetry = (
      record: ReturnType<MemoryEngine["exportTenantState"]>["records"][number],
      score: number,
    ): DesktopMemoryUsedV1 => {
      const sourceEvidence = record.provenance[0];
      const sourceConversationId =
        record.sourceConversationId ?? sourceEvidence?.sourceConversationId;
      const sourceConversationTitle =
        record.sourceConversationTitle ??
        sourceEvidence?.sourceConversationTitle;
      const projectName = record.projectId
        ? (this.options.resolveProjectName?.(record.projectId) ??
          record.projectId)
        : undefined;
      return {
        ...(record.pinned === true ? { pinned: true } : {}),
        ...(record.projectId ? { projectId: record.projectId } : {}),
        ...(projectName ? { projectName } : {}),
        recordId: record.id,
        scope:
          record.scope.type === "workspace_private"
            ? "workspace_private"
            : "user_private",
        score,
        shortLabel: formatShortMemoryUsedLabelV1(record),
        ...(sourceConversationId ? { sourceConversationId } : {}),
        ...(sourceConversationTitle ? { sourceConversationTitle } : {}),
        sourceDate: record.observedAt.slice(0, 10),
        text: record.naturalLanguage,
      };
    };

    const profileCard = memory.synthesizeOwnerProfile(access, asOf);
    if (profileCard && profileCard.records.length > 0) {
      messages.push({
        classification: "internal",
        message: {
          content: [
            {
              text: profileCard.summary,
              type: "text" as const,
            },
          ],
          id: `memory_profile_${sha256(profileCard.summary).slice(0, 24)}`,
          role: "user" as const,
          sourceTrust: "external" as const,
        },
      });
      for (const record of profileCard.records) {
        seen.add(record.id);
        usedTelemetry.push(toUsedTelemetry(record, 1));
      }
    }

    for (const result of [
      ...memoryPackage.currentFacts,
      ...memoryPackage.preferences,
      ...memoryPackage.decisions,
      ...memoryPackage.openItems,
    ]) {
      if (seen.has(result.record.id)) continue;
      seen.add(result.record.id);
      const usedItem = toUsedTelemetry(
        result.record,
        Math.round(result.score * 100) / 100,
      );
      usedTelemetry.push(usedItem);
      const projectPrefix =
        result.record.scope.type === "workspace_private" && usedItem.projectName
          ? `[Project: ${usedItem.projectName}] `
          : "";
      messages.push({
        classification: result.record.sensitivity,
        message: {
          content: [
            {
              text: `A remembered fact about the person you are helping, not about you:\n${projectPrefix}${result.record.naturalLanguage}`,
              type: "text" as const,
            },
          ],
          id: `memory_${sha256(result.record.id).slice(0, 32)}`,
          role: "user" as const,
          sourceTrust: "external" as const,
        },
      });
    }

    if (usedTelemetry.length > 0) {
      this.options.onMemoryUsed?.(usedTelemetry);
    }

    return messages;
  }

  #boundedLoop(
    initialContext: readonly BoundedChatLoopContextMessageV1[],
  ): BoundedDesktopChatLoopV1 {
    const policy = this.options.chatLoopPolicy;
    if (!policy || policy.enabled !== true) {
      throw new TypeError("The bounded chat loop is disabled.");
    }
    return new BoundedDesktopChatLoopV1({
      ...(this.options.classifySteeringNote
        ? { classifySteeringNote: this.options.classifySteeringNote }
        : {}),
      ...(this.options.compactMidLoop
        ? { compactMidLoop: this.options.compactMidLoop }
        : {}),
      ...(this.options.describeToolImages
        ? { describeToolImages: this.options.describeToolImages }
        : {}),
      ...(this.options.contextBudgetTokens === undefined
        ? {}
        : { contextBudgetTokens: this.options.contextBudgetTokens }),
      createStreamEvent: (event) => this.#event(event),
      ...(this.options.estimateCostUsdCents
        ? {
            estimateCostUsdCents: (route, usage) =>
              this.options.estimateCostUsdCents?.(route, usage) ?? 0,
          }
        : {}),
      founderState: this.options.founderState,
      ...(this.options.hooks ? { hooks: this.options.hooks } : {}),
      initialContext,
      now: this.#now,
      ...(this.options.onThinkingDelta
        ? { onThinkingDelta: this.options.onThinkingDelta }
        : {}),
      ...(this.options.onRunUsage
        ? { onRunUsage: this.options.onRunUsage }
        : {}),
      parentExecution: this.options.parentExecution,
      policy,
      providerFabric: this.options.providerFabric,
      ...(this.options.recall ? { recall: this.options.recall } : {}),
      resolveModelRoute: this.options.resolveModelRoute,
      ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
      taskEvents: this.options.taskEvents,
    });
  }

  #event(
    event: Omit<DesktopChatStreamEventV2, "contractVersion">,
  ): DesktopChatStreamEventV2 {
    const versioned = {
      ...event,
      contractVersion: DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
    } as DesktopChatStreamEventV2;
    assertDesktopChatStreamEventV2(versioned);
    return versioned;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export {
  BoundedDesktopChatLoopV1,
  ChatLoopRunStoreV1,
  createFixtureChatLoopPolicyV1,
  fallbackFailureCode,
  type BoundedChatLoopContextMessageV1,
  type BoundedChatLoopRouteV1,
  type BoundedChatLoopStreamOptionsV1,
  type ChatLoopBudgetWrapUpV1,
  type ChatLoopCompletionResultV1,
  type ChatLoopConfigurationV1,
  type ChatLoopPolicyV1,
  type ChatLoopRunUsageV1,
  type ChatLoopVerificationStatusV1,
  type ChatToolEligibilityContextV1,
  type ChatToolExecutionMetadataV1,
  type TrustedChatToolExecutionMetadataV1,
  type FixtureChatLoopConfigurationV1,
  type FixtureChatLoopPolicyInputV1,
  type FixtureChatLoopPolicyV1,
  type FixtureToolRecordV1,
  type MidLoopCompactionFnV1,
  type MidLoopCompactionInputV1,
  type ToolImageDescriberFnV1,
  type ToolImageDescriptionInputV1,
  type ParentChatExecutionV1,
  type RouteResolutionOptionsV1,
  type TrustedChatToolRegistryV1,
  type TrustedChatToolResultV1,
  type TrustedChatToolV1,
} from "./chat-loop.js";
export {
  TASK_HANDOVER_V1_VERSION,
  TASK_HANDOVER_V2_VERSION,
  assertTaskHandoverRecordV1,
  assertTaskHandoverRecordV2,
  buildTaskHandoverRecordV2,
  buildTaskHandoverV1,
  formatHandoverPromptBlockV2,
  formatTaskHandoverForPrompt,
  taskHandoverContextMessageV1,
  taskHandoverContextMessageV2,
  type BuildTaskHandoverInputV1,
  type BuildTaskHandoverInputV2,
  type HandoverPrivacyModeV2,
  type TaskHandoverRecordV1,
  type TaskHandoverRecordV2,
  type TaskHandoverTrustedIntentV2,
  type TaskHandoverVerifiedFactsV2,
} from "./handover.js";
export {
  AgentHookRegistryV1,
  PLAN_CHECKLIST_V1_VERSION,
  asksForCommitV1,
  assertPlanChecklistV1,
  createCodingCompletionStopHookV1,
  createPlanChecklistStopHookV1,
  evaluatePlanChecklist,
  type AgentHookRegistryOptionsV1,
  type CodingCompletionStopHookOptionsV1,
  type PlanChecklistEvaluationV1,
  type PlanChecklistItemStatusV1,
  type PlanChecklistItemV1,
  type PlanChecklistV1,
  type PostToolUseHookContextV1,
  type PostToolUseHookV1,
  type PreToolUseHookContextV1,
  type PreToolUseHookDecisionV1,
  type PreToolUseHookV1,
  type StopHookContextV1,
  type StopHookDecisionV1,
  type StopHookV1,
  type StopHookVerificationStatusV1,
} from "./hooks.js";
export {
  CODING_EDIT_TOOL_NAMES_V1,
  CODING_VERIFICATION_TOOL_NAMES_V1,
  classifyCodingToolCallV1,
  classifyShellCommandV1,
  createCodingVerificationStateV1,
  detectSuspiciousTestWeakeningV1,
  detectVerificationScopeV1,
  evaluateCodingVerificationStateV1,
  evaluateDomainVerificationV1,
  evaluateVerificationOutputV1,
  extractCommandFromToolArgsV1,
  formatVerificationHandoverEvidenceV1,
  inferRequiredVerificationChecksV1,
  parseVerificationExecutionEvidenceV1,
  reduceCodingVerificationLedgerEventsV1,
  reduceCodingVerificationToolEventV1,
  resolveCodingCompletionStateV1,
  splitShellCommandSegmentsV1,
  splitShellCommandWithOperatorsV1,
  type AmbiguousVerificationCheckV1,
  type ClassifiedCodingToolCallV1,
  type ClassifiedShellActionV1,
  type CodingVerificationCheckKindV1,
  type CodingVerificationEvaluationV1,
  type CodingVerificationReducerStateV1,
  type CodingVerificationScopeKindV1,
  type CodingVerificationScopeV1,
  type CodingVerificationToolEventInputV1,
  type CompletionStateV1,
  type CreateCodingVerificationStateOptionsV1,
  type DomainVerificationKindV1,
  type DomainVerificationRecordV1,
  type ShellCommandSegmentV1,
  type ShellOperatorV1,
  type StructuredVerificationEventInputV1,
  type StructuredVerificationGateStatusV1,
  type TestWeakeningFindingV1,
  type TestWeakeningReportV1,
  type VerificationCheckFailureV1,
  type VerificationCheckPassV1,
  type VerificationExecutionEvidenceV1,
} from "./verification-reducer.js";
export {
  DEFAULT_SUBAGENT_LIMITS_V1,
  MAX_SUBAGENT_CONCURRENCY,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_TASKS_PER_CALL,
  createSubagentToolsV1,
  type CreateSubagentToolsInputV1,
  type SubagentTaskInputV1,
  type SubagentTaskResultV1,
} from "./subagents.js";
export {
  READ_ONLY_COMPACTABLE_TOOLS_V1,
  buildDeterministicRoundSummary,
  classifyExecutionFailureV1,
  compactReadBurstMessages,
  computeCodingRunProfileV1,
  extractFailingAssertionSignatureV1,
  extractOwnerConstraintsV1,
  mergeIntervalsDurationMs,
  redactCodingRunProfileForExportV1,
  type ClassifiedExecutionFailureV1,
  type CodingProfileSpanV1,
  type CodingProfileStageCategoryV1,
  type CodingRunIdentifiersV1,
  type CodingRunProfileV1,
  type CodingRunStageBreakdownV1,
  type ComputeCodingRunProfileOptionsV1,
  type DeterministicRoundSummaryOptionsV1,
  type ExecutionFailureCategoryV1,
} from "./chat-loop-helpers.js";
export {
  buildTaskAcceptanceChecklistV1,
  classifyCommandFailureV1,
  evaluateTaskAcceptanceCompletenessV1,
  resolveAdaptiveReasoningEffortV1,
  type AcceptanceCategoryV1,
  type AcceptanceRequirementItemV1,
  type AdaptiveReasoningEffortV1,
  type CommandFailureClassV1,
  type FailureClassificationV1,
  type TaskAcceptanceChecklistV1,
} from "./coding-workflow.js";
export {
  extractStructuredStateLedgerV1,
  formatStructuredStateLedgerV1,
  type RejectedHypothesisV1,
  type StructuredPlanStepV1,
  type StructuredStateLedgerV1,
} from "./state-ledger.js";
export {
  runBestOfNVerifiedV1,
  scoreBestOfNCandidateV1,
  type BestOfNCandidateResultV1,
  type BestOfNCandidateSpecV1,
  type BestOfNOutcomeV1,
  type BestOfNVerificationProofV1,
} from "./best-of-n.js";
