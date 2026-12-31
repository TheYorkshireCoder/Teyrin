import { createHash, randomBytes } from "node:crypto";

import {
  CHAT_LOOP_LIMIT_CEILINGS_V1,
  DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  assertChatLoopLimitsV1,
  assertDesktopChatStreamEventV2,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type ChatLoopLimitsV1,
  type DataClassification,
  type DesktopChatStreamEventV2,
  type JsonObject,
  type ModelRequirements,
  type ModelToolDefinition,
  type ModelUsage,
  type SourceCitation,
} from "@teyrin/contracts";
import type { FounderStateRepository } from "@teyrin/founder-state";
import type { LocalStateStore } from "@teyrin/local-state";
import type { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  BoundedDesktopChatLoopV1,
  ChatLoopRunStoreV1,
  type BoundedChatLoopProviderFabricV1,
  type BoundedChatLoopRouteV1,
  type ChatToolEligibilityContextV1,
  type MidLoopCompactionFnV1,
  type RouteResolutionOptionsV1,
  type TrustedChatToolRegistryV1,
  type TrustedChatToolResultV1,
  type TrustedChatToolV1,
} from "./chat-loop.js";
import type { AgentHookRegistryV1 } from "./hooks.js";

export const MAX_SUBAGENT_CONCURRENCY = 4;
export const MAX_SUBAGENT_DEPTH = 1;
export const MAX_SUBAGENT_TASKS_PER_CALL = 8;

const ALL_DATA_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

const CLASSIFICATION_ORDER: Record<DataClassification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export const DEFAULT_SUBAGENT_LIMITS_V1: ChatLoopLimitsV1 = {
  maxCompletionTokens: 16_000,
  maxEstimatedCostUsdCents: 15,
  maxModelRounds: 8,
  maxPromptTokens: 256_000,
  maxResultBytesPerCall: 32_768,
  maxToolCalls: 20,
  maxToolCallsPerRound: 6,
  maxToolResultBytes: 262_144,
  maxTotalTokens: 272_000,
  maxWallClockMs: 180_000,
};

export interface SubagentTaskInputV1 {
  readonly allowedTools?: readonly string[];
  readonly id?: string;
  readonly label?: string;
  readonly prompt: string;
}

export interface SubagentTaskResultV1 {
  readonly classification: DataClassification;
  readonly errorCode?: string;
  readonly id: string;
  readonly label?: string;
  readonly reused?: boolean;
  readonly rounds: number;
  readonly status: "cancelled" | "completed" | "failed";
  readonly summary: string;
  readonly toolCalls: number;
  readonly totalTokens: number;
}

export interface CreateSubagentToolsInputV1 {
  /** Optional main-owned allowlist of tool names subagents may use. */
  readonly allowedTools?: readonly string[];
  /** Optional write-class parent tool names explicitly granted by main. */
  readonly allowedWriteTools?: readonly string[];
  /** Optional main-owned classifier applied to each subagent prompt (F01). */
  readonly classifyPrompt?: (text: string) => DataClassification;
  /** Optional mid-loop compaction helper for subagents. */
  readonly compactMidLoop?: MidLoopCompactionFnV1;
  /** Prompt context budget for each subagent's isolated window. */
  readonly contextBudgetTokens?: number;
  /** Current delegation depth (0 for top-level parent; >= 1 disables delegation). */
  readonly depth?: number;
  readonly estimateCostUsdCents?: (
    route: BoundedChatLoopRouteV1,
    usage: ModelUsage,
  ) => number;
  readonly founderState: FounderStateRepository;
  /** Optional main-owned lifecycle hook registry applied to subagent loops. */
  readonly hooks?: AgentHookRegistryV1;
  /** Minimum input classification floor for subagent runs (default: "internal"). */
  readonly inputClassification?: DataClassification;
  /** Optional bounded per-subagent limits (clamped to hard ceilings). */
  readonly limits?: Partial<ChatLoopLimitsV1>;
  /**
   * Gives each helper stores of its own, so its working is never one of the
   * owner's conversations. Without it, helpers use the parent's stores.
   */
  readonly isolatedStores?: (helper: {
    readonly classification: DataClassification;
    readonly conversationId: string;
    readonly limits: ChatLoopLimitsV1;
    readonly prompt: string;
  }) => {
    readonly founderState: FounderStateRepository;
    readonly runStore: ChatLoopRunStoreV1;
    readonly taskEvents: TransactionalTaskEventStoreV2;
  };
  /** LocalStateStore used to create a ChatLoopRunStoreV1 if runStore is omitted. */
  readonly localState?: LocalStateStore;
  /** Maximum concurrent subagents per call (clamped to 1..4; default: 4). */
  readonly maxConcurrent?: number;
  readonly monotonicNowMs?: () => number;
  readonly now?: () => Date;
  /** Told, in a few words, how far a running call has got. */
  readonly onProgress?: (toolCallId: string, detail: string) => void;
  /** Parent tool registry whose tools are filtered into isolated subagent registries. */
  readonly parentRegistry: TrustedChatToolRegistryV1;
  readonly providerFabric: BoundedChatLoopProviderFabricV1;
  readonly resolveModelRoute: (
    requirements: ModelRequirements,
    options?: RouteResolutionOptionsV1,
  ) => BoundedChatLoopRouteV1 | Promise<BoundedChatLoopRouteV1>;
  /** Optional ChatLoopRunStoreV1; created from localState when omitted. */
  readonly runStore?: ChatLoopRunStoreV1;
  readonly session: AuthenticatedControlPlaneSessionV2;
  readonly taskEvents: TransactionalTaskEventStoreV2;
}

function maxClassification(
  left: DataClassification,
  right: DataClassification,
): DataClassification {
  return CLASSIFICATION_ORDER[left] >= CLASSIFICATION_ORDER[right]
    ? left
    : right;
}

function normaliseSubagentLimits(
  overrides: Partial<ChatLoopLimitsV1> | undefined,
): ChatLoopLimitsV1 {
  const clamp = (
    value: number | undefined,
    fallback: number,
    ceiling: number,
  ): number => {
    const candidate = value ?? fallback;
    if (!Number.isSafeInteger(candidate) || candidate < 1) {
      throw new TypeError("Subagent limit must be a positive integer.");
    }
    return Math.min(candidate, ceiling);
  };

  const maxModelRounds = clamp(
    overrides?.maxModelRounds,
    DEFAULT_SUBAGENT_LIMITS_V1.maxModelRounds,
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxModelRounds,
  );
  const maxToolCalls = clamp(
    overrides?.maxToolCalls,
    DEFAULT_SUBAGENT_LIMITS_V1.maxToolCalls,
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCalls,
  );
  const maxToolCallsPerRound = Math.min(
    clamp(
      overrides?.maxToolCallsPerRound,
      DEFAULT_SUBAGENT_LIMITS_V1.maxToolCallsPerRound,
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolCallsPerRound,
    ),
    maxToolCalls,
  );
  const maxToolResultBytes = clamp(
    overrides?.maxToolResultBytes,
    DEFAULT_SUBAGENT_LIMITS_V1.maxToolResultBytes,
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxToolResultBytes,
  );
  const maxResultBytesPerCall = Math.min(
    clamp(
      overrides?.maxResultBytesPerCall,
      DEFAULT_SUBAGENT_LIMITS_V1.maxResultBytesPerCall,
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxResultBytesPerCall,
    ),
    maxToolResultBytes,
  );
  const maxPromptTokens = clamp(
    overrides?.maxPromptTokens,
    DEFAULT_SUBAGENT_LIMITS_V1.maxPromptTokens,
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxPromptTokens,
  );
  const maxCompletionTokens = clamp(
    overrides?.maxCompletionTokens,
    DEFAULT_SUBAGENT_LIMITS_V1.maxCompletionTokens,
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxCompletionTokens,
  );
  const minTotal = maxPromptTokens + maxCompletionTokens;
  const maxTotalTokens = Math.min(
    Math.max(
      clamp(
        overrides?.maxTotalTokens,
        DEFAULT_SUBAGENT_LIMITS_V1.maxTotalTokens,
        CHAT_LOOP_LIMIT_CEILINGS_V1.maxTotalTokens,
      ),
      minTotal,
    ),
    CHAT_LOOP_LIMIT_CEILINGS_V1.maxTotalTokens,
  );
  const limits: ChatLoopLimitsV1 = {
    maxCompletionTokens,
    maxEstimatedCostUsdCents: clamp(
      overrides?.maxEstimatedCostUsdCents,
      DEFAULT_SUBAGENT_LIMITS_V1.maxEstimatedCostUsdCents,
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxEstimatedCostUsdCents,
    ),
    maxModelRounds,
    maxPromptTokens,
    maxResultBytesPerCall,
    maxToolCalls,
    maxToolCallsPerRound,
    maxToolResultBytes,
    maxTotalTokens,
    maxWallClockMs: clamp(
      overrides?.maxWallClockMs,
      DEFAULT_SUBAGENT_LIMITS_V1.maxWallClockMs,
      CHAT_LOOP_LIMIT_CEILINGS_V1.maxWallClockMs,
    ),
  };
  assertChatLoopLimitsV1(limits);
  return limits;
}

function createSubagentRegistry(
  parentRegistry: TrustedChatToolRegistryV1,
  mainAllowedTools: ReadonlySet<string> | undefined,
  mainAllowedWriteTools: ReadonlySet<string>,
  taskAllowedTools: ReadonlySet<string> | undefined,
): TrustedChatToolRegistryV1 {
  const isPermitted = (tool: TrustedChatToolV1): boolean => {
    // Recursion depth cap: subagents can never see or spawn agents.* tools.
    if (tool.name === "agents.run" || tool.name.startsWith("agents.")) {
      return false;
    }
    if (tool.effectClass === "write" && !mainAllowedWriteTools.has(tool.name)) {
      return false;
    }
    if (mainAllowedTools && !mainAllowedTools.has(tool.name)) {
      return false;
    }
    if (taskAllowedTools && !taskAllowedTools.has(tool.name)) {
      return false;
    }
    return true;
  };
  const entries = (
    context: ChatToolEligibilityContextV1,
  ): readonly TrustedChatToolV1[] =>
    parentRegistry.entries(context).filter(isPermitted);
  return Object.freeze({
    entries,
    get: (context: ChatToolEligibilityContextV1, name: string) =>
      entries(context).find((tool) => tool.name === name),
  });
}

function agentsRunDefinition(maxConcurrent: number): ModelToolDefinition {
  return {
    description: `Give one self-contained task (via prompt) or several independent tasks at once (via tasks, up to ${maxConcurrent} at a time) to helpers (subagents), each with its own clean context and the read-only tools, such as web search. Use it when the person asks for helpers or agents, or when parts of a job can be worked on separately. Say everything a helper needs in its prompt, ask for short findings with a link to the page behind each fact that was looked up, and give each a label of a word or two, which the person sees. Helpers cannot start helpers of their own.`,
    inputSchema: {
      additionalProperties: false,
      properties: {
        allowedTools: {
          description:
            "Optional subset of permitted tool names to expose to a single subagent.",
          items: { maxLength: 64, minLength: 1, type: "string" },
          maxItems: 32,
          minItems: 0,
          type: "array",
        },
        batchId: {
          description:
            "Optional identifier for resuming a multi-item batch without re-running already completed items.",
          maxLength: 80,
          minLength: 1,
          type: "string",
        },
        label: {
          description: "Optional short label for a single subagent task.",
          maxLength: 120,
          minLength: 1,
          type: "string",
        },
        prompt: {
          description: "Self-contained prompt for a single isolated subagent.",
          maxLength: 16_384,
          minLength: 1,
          type: "string",
        },
        tasks: {
          description: `Parallel array of isolated subagent tasks (executed with concurrency capped at ${maxConcurrent}).`,
          items: {
            additionalProperties: false,
            properties: {
              allowedTools: {
                description:
                  "Optional subset of permitted tool names for this subagent.",
                items: { maxLength: 64, minLength: 1, type: "string" },
                maxItems: 32,
                minItems: 0,
                type: "array",
              },
              id: {
                description:
                  "Optional identifier for correlating this task result.",
                maxLength: 64,
                minLength: 1,
                type: "string",
              },
              label: {
                description: "Optional short label describing this task.",
                maxLength: 120,
                minLength: 1,
                type: "string",
              },
              prompt: {
                description:
                  "Self-contained prompt for this isolated subagent.",
                maxLength: 16_384,
                minLength: 1,
                type: "string",
              },
            },
            required: ["prompt"],
            type: "object",
          },
          maxItems: MAX_SUBAGENT_TASKS_PER_CALL,
          minItems: 1,
          type: "array",
        },
      },
      type: "object",
    },
    name: "agents.run",
  };
}

function parseSubagentTasks(
  argumentsValue: JsonObject,
): readonly SubagentTaskInputV1[] {
  const tasksField = argumentsValue.tasks;
  if (Array.isArray(tasksField) && tasksField.length > 0) {
    return tasksField.map((entry, index) => {
      const record = entry as Record<string, unknown>;
      const prompt =
        typeof record.prompt === "string" ? record.prompt.trim() : "";
      if (prompt.length === 0) {
        throw new TypeError(`Subagent task ${index + 1} requires a prompt.`);
      }
      const allowedTools = Array.isArray(record.allowedTools)
        ? record.allowedTools.filter(
            (name): name is string => typeof name === "string",
          )
        : undefined;
      return {
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        id:
          typeof record.id === "string" && record.id.trim().length > 0
            ? record.id.trim()
            : `subagent_${index + 1}`,
        ...(typeof record.label === "string" && record.label.trim().length > 0
          ? { label: record.label.trim() }
          : {}),
        prompt,
      };
    });
  }
  const promptField = argumentsValue.prompt;
  if (typeof promptField === "string" && promptField.trim().length > 0) {
    const allowedTools = Array.isArray(argumentsValue.allowedTools)
      ? argumentsValue.allowedTools.filter(
          (name): name is string => typeof name === "string",
        )
      : undefined;
    return [
      {
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        id: "subagent_1",
        ...(typeof argumentsValue.label === "string" &&
        argumentsValue.label.trim().length > 0
          ? { label: argumentsValue.label.trim() }
          : {}),
        prompt: promptField.trim(),
      },
    ];
  }
  throw new TypeError(
    "agents.run requires either a non-empty 'prompt' or a non-empty 'tasks' array.",
  );
}

async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current]!, current);
    }
  });
  await Promise.all(runners);
  return results;
}

/** "2 of 3 done, still on Apple Notes", or who is working when none are. */
export function describeHelperProgress(
  tasks: readonly SubagentTaskInputV1[],
  working: ReadonlySet<SubagentTaskInputV1>,
): string {
  const done = tasks.length - working.size;
  const names = [...working].flatMap(({ label }) =>
    label ? [label.replace(/\s+/gu, " ").slice(0, 32)] : [],
  );
  const still = names.length === working.size ? names.join(", ") : "";
  if (tasks.length === 1) return still;
  if (done === 0) return still || `${tasks.length} helpers at once`;
  return `${done} of ${tasks.length} done${still ? `, still on ${still}` : ""}`;
}

/**
 * Creates the `agents.run` tool for isolated single or parallel subagent
 * delegation. Returns an empty array when depth >= 1 so subagents can never
 * spawn further subagents.
 */
export function createSubagentToolsV1(
  input: CreateSubagentToolsInputV1,
): readonly TrustedChatToolV1[] {
  const depth = input.depth ?? 0;
  if (!Number.isSafeInteger(depth) || depth < 0) {
    throw new TypeError("Subagent depth must be a non-negative integer.");
  }
  if (depth >= MAX_SUBAGENT_DEPTH) {
    return Object.freeze([]);
  }
  const limits = normaliseSubagentLimits(input.limits);
  const runStore =
    input.runStore ??
    (input.localState
      ? new ChatLoopRunStoreV1(input.localState, limits)
      : undefined);
  if (!runStore) {
    throw new TypeError(
      "createSubagentToolsV1 requires either runStore or localState.",
    );
  }
  const maxConcurrent = Math.min(
    MAX_SUBAGENT_CONCURRENCY,
    Math.max(1, input.maxConcurrent ?? MAX_SUBAGENT_CONCURRENCY),
  );
  const now = input.now ?? (() => new Date());
  const monotonicNowMs = input.monotonicNowMs ?? (() => Date.now());
  const mainAllowedTools = input.allowedTools
    ? new Set(input.allowedTools)
    : undefined;
  const mainAllowedWriteTools = new Set(input.allowedWriteTools ?? []);
  const baseClassification: DataClassification =
    input.inputClassification ?? "internal";
  const batchCheckpoints = new Map<
    string,
    Map<
      string,
      {
        readonly citations: readonly SourceCitation[];
        readonly result: SubagentTaskResultV1;
      }
    >
  >();
  const batchKey = (batchId: string) =>
    `${input.session.scope.tenantId}:${input.session.scope.userId}:${input.session.scope.workspaceId}:${batchId}`;
  const itemFingerprint = (
    batchId: string,
    task: SubagentTaskInputV1,
    index: number,
  ) =>
    createHash("sha256")
      .update(
        JSON.stringify({
          allowedTools: task.allowedTools
            ? [...task.allowedTools].sort()
            : undefined,
          batchId,
          id: task.id ?? `subagent_${index + 1}`,
          prompt: task.prompt,
        }),
        "utf8",
      )
      .digest("hex");

  const tool: TrustedChatToolV1 = {
    applicableClassifications: ALL_DATA_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: agentsRunDefinition(maxConcurrent),
    deriveResultClassification: (record) =>
      maxClassification(
        baseClassification,
        record.classification ?? "internal",
      ),
    effectClass: mainAllowedWriteTools.size > 0 ? "write" : "read",
    isEligible: () => depth < MAX_SUBAGENT_DEPTH,
    label: "Working with helpers…",
    maxResultBytes: limits.maxResultBytesPerCall,
    name: "agents.run",
    execute: async (
      argumentsValue,
      signal,
      metadata,
    ): Promise<TrustedChatToolResultV1> => {
      if (signal?.aborted) {
        throw new Error("Subagent execution was cancelled.");
      }
      const liveFloor: DataClassification = metadata?.currentClassification
        ? maxClassification(baseClassification, metadata.currentClassification)
        : baseClassification;
      let tasks: readonly SubagentTaskInputV1[];
      try {
        tasks = parseSubagentTasks(argumentsValue);
      } catch (error) {
        return {
          classification: liveFloor,
          content:
            error instanceof Error
              ? error.message
              : "Invalid agents.run arguments.",
          status: "error",
        };
      }

      const batchId =
        typeof argumentsValue.batchId === "string" &&
        argumentsValue.batchId.trim().length > 0
          ? argumentsValue.batchId.trim()
          : undefined;
      const savedBatch = batchId
        ? (batchCheckpoints.get(batchKey(batchId)) ?? new Map())
        : undefined;
      if (batchId && savedBatch) {
        batchCheckpoints.set(batchKey(batchId), savedBatch);
      }

      const callKey = metadata?.toolCallId ?? randomBytes(8).toString("hex");
      const citations: SourceCitation[] = [];

      const working = new Set(tasks);
      const report = () => {
        if (metadata?.toolCallId) {
          input.onProgress?.(
            metadata.toolCallId,
            describeHelperProgress(tasks, working),
          );
        }
      };

      const results = await runWithConcurrencyLimit(
        tasks,
        maxConcurrent,
        async (task, index): Promise<SubagentTaskResultV1> => {
          const itemKey = batchId
            ? itemFingerprint(batchId, task, index)
            : undefined;
          if (itemKey && savedBatch?.has(itemKey)) {
            const cached = savedBatch.get(itemKey)!;
            citations.push(...cached.citations);
            return { ...cached.result, reused: true };
          }
          const promptClassification = input.classifyPrompt
            ? input.classifyPrompt(task.prompt)
            : liveFloor;
          const taskClassification = maxClassification(
            liveFloor,
            promptClassification,
          );
          const taskIdSuffix = createHash("sha256")
            .update(
              `${callKey}:${index}:${task.id ?? index}:${now().toISOString()}:${randomBytes(8).toString("hex")}`,
              "utf8",
            )
            .digest("hex")
            .slice(0, 24);
          const conversationId = `subconv_${taskIdSuffix}`;
          const taskId = `subtask_${taskIdSuffix}`;
          const idempotencyKey = `subrun_${taskIdSuffix}`;
          const taskAllowedSet =
            task.allowedTools !== undefined
              ? new Set(task.allowedTools)
              : undefined;
          const subRegistry = createSubagentRegistry(
            input.parentRegistry,
            mainAllowedTools,
            mainAllowedWriteTools,
            taskAllowedSet,
          );
          const stores = input.isolatedStores?.({
            classification: taskClassification,
            conversationId,
            limits,
            prompt: task.prompt,
          }) ?? {
            founderState: input.founderState,
            runStore,
            taskEvents: input.taskEvents,
          };
          const loop = new BoundedDesktopChatLoopV1({
            ...(input.compactMidLoop
              ? { compactMidLoop: input.compactMidLoop }
              : {}),
            ...(input.contextBudgetTokens !== undefined
              ? { contextBudgetTokens: input.contextBudgetTokens }
              : {}),
            createStreamEvent: (event) => {
              const versioned = {
                ...event,
                contractVersion: DESKTOP_CHAT_STREAM_V4_CONTRACT_VERSION,
              } as DesktopChatStreamEventV2;
              assertDesktopChatStreamEventV2(versioned);
              return versioned;
            },
            ...(input.estimateCostUsdCents
              ? { estimateCostUsdCents: input.estimateCostUsdCents }
              : {}),
            founderState: stores.founderState,
            ...(input.hooks ? { hooks: input.hooks } : {}),
            now,
            policy: {
              configuration: { parallelToolCalls: true },
              enabled: true,
              limits,
              monotonicNowMs,
              registry: subRegistry,
              runStore: stores.runStore,
            },
            providerFabric: input.providerFabric,
            resolveModelRoute: (requirements, routeOptions) =>
              input.resolveModelRoute(requirements, {
                excludedRoutes: routeOptions?.excludedRoutes ?? [],
                prompt: task.prompt,
              }),
            taskEvents: stores.taskEvents,
          });
          const requestInput: AuthenticatedDesktopChatRequestV2 = {
            idempotencyKey,
            inputClassification: taskClassification,
            request: {
              contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
              conversationId,
              modelRoute: "auto",
              prompt: task.prompt,
            },
            session: input.session,
            taskId,
          };

          let text = "";
          let subRunId: string | undefined;
          const itemCitations: SourceCitation[] = [];
          try {
            for await (const event of loop.stream(requestInput, {
              onRunStarted: (id) => {
                subRunId = id;
              },
              ...(signal ? { signal } : {}),
            })) {
              report();
              if (event.type === "chat.delta") {
                text += event.content;
              } else if (event.type === "chat.response_reset") {
                text = "";
              } else if (event.type === "chat.citation" && event.citation) {
                citations.push(event.citation.citation);
                itemCitations.push(event.citation.citation);
              }
            }
            const ledger = subRunId
              ? stores.runStore.events(input.session.scope, subRunId)
              : [];
            const terminal = ledger.at(-1);
            const finalClassification =
              terminal?.payload.kind === "run.completed"
                ? terminal.payload.finalClassification
                : taskClassification;
            const rounds = terminal?.budget.modelRounds ?? 1;
            const toolCalls = terminal?.budget.toolCalls ?? 0;
            const totalTokens =
              loop.lastRunUsage?.totalTokens ??
              terminal?.budget.totalTokens ??
              0;
            const completedResult: SubagentTaskResultV1 = {
              classification: maxClassification(
                taskClassification,
                finalClassification,
              ),
              id: task.id ?? `subagent_${index + 1}`,
              ...(task.label ? { label: task.label } : {}),
              rounds,
              status: "completed",
              summary: text.trim().slice(0, 6_000) || "(no output)",
              toolCalls,
              totalTokens,
            };
            if (itemKey && savedBatch) {
              savedBatch.set(itemKey, {
                citations: itemCitations,
                result: completedResult,
              });
            }
            return completedResult;
          } catch (error) {
            if (signal?.aborted) {
              throw error;
            }
            const ledger = subRunId
              ? stores.runStore.events(input.session.scope, subRunId)
              : [];
            const terminal = ledger.at(-1);
            const observedFailureClassification =
              ledger.reduce<DataClassification>((current, entry) => {
                if (
                  "classification" in entry.payload &&
                  typeof entry.payload.classification === "string"
                ) {
                  return maxClassification(
                    current,
                    entry.payload.classification as DataClassification,
                  );
                }
                return current;
              }, taskClassification);
            const code =
              terminal?.payload.kind === "run.failed"
                ? terminal.payload.errorCode
                : error instanceof Error && "code" in error
                  ? String((error as { code: unknown }).code)
                  : "subagent_failed";
            return {
              classification: observedFailureClassification,
              errorCode: code,
              id: task.id ?? `subagent_${index + 1}`,
              ...(task.label ? { label: task.label } : {}),
              rounds: terminal?.budget.modelRounds ?? 0,
              status: "failed",
              summary:
                error instanceof Error
                  ? error.message.slice(0, 1_000)
                  : "Subagent task failed.",
              toolCalls: terminal?.budget.toolCalls ?? 0,
              totalTokens:
                loop.lastRunUsage?.totalTokens ??
                terminal?.budget.totalTokens ??
                0,
            };
          } finally {
            working.delete(task);
            report();
          }
        },
      );

      if (signal?.aborted) {
        throw new Error("Subagent execution was cancelled.");
      }

      const highestClassification = results.reduce<DataClassification>(
        (current, entry) => maxClassification(current, entry.classification),
        liveFloor,
      );
      const anyCompleted = results.some(
        (entry) => entry.status === "completed",
      );
      const uniqueCitationMap = new Map<string, SourceCitation>();
      for (const citation of citations) {
        uniqueCitationMap.set(citation.sourceId, citation);
      }
      const dedupedCitations = [...uniqueCitationMap.values()];

      return {
        ...(dedupedCitations.length > 0 ? { citations: dedupedCitations } : {}),
        classification: highestClassification,
        content: JSON.stringify(
          {
            completed: results.filter((r) => r.status === "completed").length,
            note: "Answer in your own words. Keep the helpers' source links beside the facts they support, and say so if a helper failed.",
            failed: results.filter((r) => r.status === "failed").length,
            results: results.map((entry) => ({
              ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
              id: entry.id,
              ...(entry.label ? { label: entry.label } : {}),
              ...(entry.reused ? { reused: true } : {}),
              rounds: entry.rounds,
              status: entry.status,
              summary: entry.summary,
              toolCalls: entry.toolCalls,
              totalTokens: entry.totalTokens,
            })),
            total: results.length,
          },
          null,
          2,
        ),
        status: anyCompleted ? "success" : "error",
      };
    },
  };

  return Object.freeze([Object.freeze(tool)]);
}
