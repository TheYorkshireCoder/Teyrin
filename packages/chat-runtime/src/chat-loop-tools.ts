import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";

import {
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  TASK_EVENT_V2_CONTRACT_VERSION,
  assertChatLoopLimitsV1,
  assertChatRunArtifactLocatorV1,
  assertModelToolCallContentBlock,
  describeModelToolArgumentProblem,
  parseModelToolArguments,
  repairModelToolArguments,
  type CanonicalMessage,
  type ChatLoopLimitsV1,
  type DataClassification,
  type DesktopChatStreamEventV2,
  type JsonObject,
  type ModelToolCallContentBlock,
  type ModelToolDefinition,
} from "@teyrin/contracts";
import { stableJson } from "@teyrin/local-state";

import {
  assertTrustedCitation,
  boundedToolResult,
  boundedToolResultWithSuffix,
  checkCancelled,
  elapsedSince,
  formatImageMetadataNote,
  isMalformedToolArgumentsWrapper,
  loopLedgerKey,
  maxClassification,
  nextToolResult,
  normaliseToolImages,
  numberArgument,
  safeToolFailureReason,
  sha256,
  stringArgument,
  taskLedgerKey,
  waitForFixture,
} from "./chat-loop-helpers.js";
import { ChatLoopRunStoreV1 } from "./chat-loop-persistence.js";
import {
  ALL_DATA_CLASSIFICATIONS,
  CLASSIFICATION_ORDER,
  MAX_RUN_ARTIFACTS,
  MID_LOOP_BATCH_KEEP_VERBATIM_ROUNDS,
  ChatLoopCancelledError,
  ChatLoopFailureError,
  IntentionalFixtureInterruptionError,
  type BoundedChatLoopDependenciesV1,
  type ChatToolEligibilityContextV1,
  type FixtureChatLoopConfigurationV1,
  type FixtureChatLoopPolicyInputV1,
  type FixtureChatLoopPolicyV1,
  type FixtureToolRecordV1,
  type LoopRunContext,
  type NormalisedFixtureChatLoopConfigurationV1,
  type PlannedToolExecution,
  type RecentReadCallEntry,
  type TrustedChatToolRegistryV1,
  type TrustedChatToolV1,
} from "./chat-loop-types.js";

/**
 * The only 11F-2 registry factory. It is closed over fixture.lookup and
 * fixture.calculate; callers cannot provide a callback, endpoint or secret.
 */
export function createFixtureChatLoopPolicyV1(
  input: FixtureChatLoopPolicyInputV1,
): FixtureChatLoopPolicyV1 {
  const limits = input.limits ?? DEFAULT_CHAT_LOOP_LIMITS_V1;
  assertChatLoopLimitsV1(limits);
  const configuration = normaliseFixtureConfiguration(
    input.configuration ?? {},
  );
  return {
    configuration,
    enabled: true,
    limits,
    monotonicNowMs: input.monotonicNowMs ?? (() => Date.now()),
    registry: createFixtureToolRegistry(configuration, limits),
    runStore: new ChatLoopRunStoreV1(input.localState, limits),
  };
}

export function registryEntries(
  dependencies: BoundedChatLoopDependenciesV1,
  round: number,
  classification: DataClassification,
): readonly TrustedChatToolV1[] {
  return dependencies.policy.registry.entries({ classification, round });
}

/**
 * Names smaller models often give the document tools. The real tool still has
 * to be offered, and its own argument checks and approvals apply as always.
 */
const TOOL_NAME_SLIPS: Readonly<Record<string, string>> = {
  "document.create": "documents.create",
  "document.edit": "documents.edit",
  "documents.fill": "documents.edit",
  "documents.export": "documents.save",
  "documents.write": "documents.create",
  "files.create": "documents.create",
  "files.edit": "documents.edit",
  "files.fill": "documents.edit",
};

export function toolForCall(
  dependencies: BoundedChatLoopDependenciesV1,
  context: LoopRunContext,
  round: number,
  classification: DataClassification,
  call: ModelToolCallContentBlock,
): TrustedChatToolV1 | undefined {
  void context;
  const { registry } = dependencies.policy;
  const meant = Object.hasOwn(TOOL_NAME_SLIPS, call.name)
    ? TOOL_NAME_SLIPS[call.name]
    : undefined;
  return (
    registry.get({ classification, round }, call.name) ??
    (meant ? registry.get({ classification, round }, meant) : undefined)
  );
}

export function assertNewCallIds(
  dependencies: BoundedChatLoopDependenciesV1,
  context: LoopRunContext,
  calls: readonly ModelToolCallContentBlock[],
): void {
  const proposed = new Set<string>();
  for (const call of calls) {
    if (proposed.has(call.id)) {
      throw new ChatLoopFailureError(
        "provider_duplicate_tool_call",
        "Provider repeated a tool call identifier.",
      );
    }
    proposed.add(call.id);
  }
  if (calls.length === 0) return;
  const historical = dependencies.policy.runStore.seenCallIdsForConversation(
    context.input.session.scope,
    context.input.request.conversationId,
  );
  for (const call of calls) {
    if (historical.has(call.id)) {
      throw new ChatLoopFailureError(
        "provider_duplicate_tool_call",
        "Provider reused a historical tool call identifier.",
      );
    }
  }
}

/**
 * Fixes a harmless type slip (such as "20" for 20) before the call is planned,
 * so hooks, approvals, the ledger and the tool all see the same arguments.
 * Arguments that are already valid are never touched.
 */
function withRepairedArguments(
  call: ModelToolCallContentBlock,
  tool: TrustedChatToolV1,
): ModelToolCallContentBlock {
  const schema = tool.definition.inputSchema;
  try {
    parseModelToolArguments(call.argumentsJson, schema);
    return call;
  } catch {
    const repaired = repairModelToolArguments(call.argumentsJson, schema);
    return repaired === undefined ? call : { ...call, argumentsJson: repaired };
  }
}

export async function* executeToolBatch(
  dependencies: BoundedChatLoopDependenciesV1,
  context: LoopRunContext,
  round: number,
  calls: readonly ModelToolCallContentBlock[],
  signal: AbortSignal | undefined,
  remainingWallClockMs: (context: LoopRunContext) => number,
  assertWithinWallClock: (context: LoopRunContext) => void,
): AsyncGenerator<DesktopChatStreamEventV2> {
  checkCancelled(signal);
  context.toolRounds += 1;
  const initialPlans: PlannedToolExecution[] = calls.map((proposedCall) => {
    const tool = toolForCall(
      dependencies,
      context,
      round,
      context.classification,
      proposedCall,
    );
    const call = tool
      ? withRepairedArguments(
          tool.name === proposedCall.name
            ? proposedCall
            : { ...proposedCall, name: tool.name },
          tool,
        )
      : proposedCall;
    if (!tool) {
      const names = registryEntries(
        dependencies,
        round,
        context.classification,
      ).map((entry) => entry.name);
      return {
        call,
        errorCode: "tool_unavailable",
        result: {
          classification: "internal",
          // A model that only misread a name can then call the right one,
          // rather than tell the person it was done.
          content: `That tool is not available here, so nothing was done.${names.length ? ` The tools are: ${names.slice(0, 80).join(", ")}. Call the right one, or say plainly that it could not be done.` : ""}`,
          status: "error",
        },
      };
    }
    if (isMalformedToolArgumentsWrapper(call.argumentsJson)) {
      return {
        call,
        errorCode: "tool_arguments_invalid",
        result: {
          classification: "internal",
          content:
            "The requested tool arguments are invalid: malformed JSON could not be parsed. Retry with a valid JSON object matching the tool schema.",
          status: "error",
        },
        toolEffectClass: tool.effectClass,
      };
    }
    try {
      assertModelToolCallContentBlock(call, tool.definition);
      const parsedArguments = parseModelToolArguments(
        call.argumentsJson,
        tool.definition.inputSchema,
      );
      return {
        call,
        parsedArguments,
        tool,
        toolEffectClass: tool.effectClass,
      };
    } catch {
      const problem = describeModelToolArgumentProblem(
        call.argumentsJson,
        tool.definition.inputSchema,
      );
      return {
        call,
        errorCode: "tool_arguments_invalid",
        result: {
          classification: "internal",
          content: `The requested tool arguments are invalid: ${problem}. Nothing was run. Retry ${tool.name} with arguments that match its schema.`,
          status: "error",
        },
        toolEffectClass: tool.effectClass,
      };
    }
  });
  const plans: PlannedToolExecution[] = [];
  for (const plan of initialPlans) {
    checkCancelled(signal);
    if (
      plan.tool &&
      plan.parsedArguments &&
      dependencies.hooks?.hasPreToolUse
    ) {
      const decision = await dependencies.hooks.runPreToolUse(
        {
          argumentsValue: plan.parsedArguments,
          classification: context.classification,
          conversationId: context.input.request.conversationId,
          effectClass: plan.tool.effectClass,
          round,
          runId: context.runId,
          taskId: context.input.taskId,
          toolCallId: plan.call.id,
          toolName: plan.tool.name,
        },
        signal,
      );
      checkCancelled(signal);
      if (decision.action === "block") {
        plans.push({
          call: plan.call,
          errorCode: "hook_blocked",
          parsedArguments: plan.parsedArguments,
          result: {
            classification: "internal",
            content: `Tool call blocked by PreToolUse hook: ${decision.reason}`,
            status: "error",
          },
          toolEffectClass: plan.tool.effectClass,
        });
        continue;
      }
    }
    plans.push(plan);
  }
  for (const plan of plans) {
    checkCancelled(signal);
    const tool = plan.tool;
    if (!tool) continue;
    const requestHash = sha256(stableJson(plan.call));
    dependencies.founderState.transaction((transaction) => {
      dependencies.taskEvents.appendInTransaction(
        transaction,
        context.input.session,
        {
          contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
          idempotencyKey: taskLedgerKey(
            context.runId,
            `${round}-${plan.call.id}-started`,
          ),
          occurredAt: dependencies.now().toISOString(),
          payload: {
            kind: "tool.started",
            requestHash,
            toolCallId: plan.call.id,
            toolName: tool.name,
          },
          taskId: context.input.taskId,
          type: "tool.started",
        },
      );
      dependencies.policy.runStore.appendInTransaction(transaction, {
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          round,
          `tool-${plan.call.id}-started`,
        ),
        occurredAt: dependencies.now().toISOString(),
        payload: {
          kind: "tool.started",
          requestHash,
          toolCallId: plan.call.id,
          toolName: tool.name,
        },
        round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "tool_execution",
        taskId: context.input.taskId,
        type: "tool.started",
      });
    });
    yield dependencies.createStreamEvent({
      conversationId: context.input.request.conversationId,
      occurredAt: dependencies.now().toISOString(),
      requestId: context.requestId,
      sequence: context.sequence++,
      taskId: context.input.taskId,
      toolProgress: { label: tool.label, phase: "running", round },
      type: "chat.tool_progress",
    });
  }
  if (dependencies.policy.configuration.interruptAfterToolStarted) {
    throw new IntentionalFixtureInterruptionError();
  }
  const prunedThrough = Math.max(
    context.prunedThroughRound ?? 0,
    context.midLoopSummary?.throughRound ?? 0,
  );
  const execute = async (
    plan: PlannedToolExecution,
  ): Promise<PlannedToolExecution> => {
    if (!plan.tool) return plan;
    if (plan.tool.name === "code.read" && plan.parsedArguments) {
      const readKey = buildReadSignature(plan.tool.name, plan.parsedArguments);
      const existing = context.recentReadCalls?.get(readKey);
      if (
        existing &&
        existing.lastRound > prunedThrough &&
        round - existing.lastRound <= MID_LOOP_BATCH_KEEP_VERBATIM_ROUNDS
      ) {
        const trackedPath =
          existing.path ?? extractPrimaryReadPath(plan.parsedArguments);
        const hasHashVerificationSource = Boolean(
          dependencies.getFileContentHash ||
          dependencies.policy.getFileContentHash ||
          dependencies.workspaceRoot ||
          dependencies.policy.workspaceRoot ||
          existing.contentHash ||
          existing.resolvedPath ||
          (trackedPath && isAbsolute(trackedPath)),
        );
        let canSuppress = false;
        if (!hasHashVerificationSource) {
          canSuppress = true;
        } else if (existing.contentHash && trackedPath) {
          const currentHash = await resolveCurrentFileContentHash(
            dependencies,
            trackedPath,
            plan.parsedArguments,
            existing.resolvedPath,
          );
          canSuppress =
            currentHash !== undefined &&
            contentHashesMatch(existing.contentHash, currentHash);
        }
        if (canSuppress) {
          return {
            ...plan,
            dedupShortCircuited: true,
            durationMs: 0,
            result: {
              classification: existing.classification,
              content: `[Already in recent context from round ${existing.lastRound} — unchanged since last read; do not re-read unchanged files, proceed with edits or verification.]`,
              status: "success",
            },
          };
        }
      }
    }
    const startedAt = dependencies.now().getTime();
    const remaining = remainingWallClockMs(context);
    if (remaining < 1) {
      throw new ChatLoopFailureError(
        "wall_clock_limit",
        "The chat loop reached its wall-clock limit.",
      );
    }
    const boundary = new AbortController();
    const propagateCancellation = () => boundary.abort();
    signal?.addEventListener("abort", propagateCancellation, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      boundary.abort();
    }, remaining);
    try {
      const argumentsValue = parseModelToolArguments(
        plan.call.argumentsJson,
        plan.tool.definition.inputSchema,
      );
      const result = await nextToolResult(
        context.earlyLookups?.claim(plan.call, boundary.signal) ??
          plan.tool.execute(argumentsValue, boundary.signal, {
            currentClassification: context.classification,
            toolCallId: plan.call.id,
          }),
        boundary.signal,
      );
      if (timedOut) {
        throw new ChatLoopFailureError(
          "wall_clock_limit",
          "The chat loop reached its wall-clock limit.",
        );
      }
      return {
        ...plan,
        durationMs: elapsedSince(startedAt, dependencies.now().getTime()),
        result,
      };
    } catch (error) {
      if (signal?.aborted === true) throw new ChatLoopCancelledError();
      if (timedOut) {
        throw new ChatLoopFailureError(
          "wall_clock_limit",
          "The chat loop reached its wall-clock limit.",
        );
      }
      if (error instanceof ChatLoopCancelledError) throw error;
      return {
        ...plan,
        durationMs: elapsedSince(startedAt, dependencies.now().getTime()),
        errorCode: "tool_execution_failed",
        result: {
          // The reason may echo what the tool was working on, so it is never
          // labelled below the conversation's own classification (F01).
          classification: maxClassification("internal", context.classification),
          content: `${plan.tool.name} failed: ${safeToolFailureReason(error)}`,
          status: "error",
        },
      };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", propagateCancellation);
      boundary.abort();
    }
  };
  const completedPlans: PlannedToolExecution[] = [];
  if (dependencies.policy.configuration.parallelToolCalls) {
    let index = 0;
    while (index < plans.length) {
      checkCancelled(signal);
      assertWithinWallClock(context);
      const current = plans[index]!;
      if (current.tool?.effectClass === "write") {
        const done = await execute(current);
        completedPlans.push(
          await applyReadWriteCacheUpdate(dependencies, context, done, round),
        );
        index += 1;
        continue;
      }
      const readGroup: PlannedToolExecution[] = [];
      while (
        index < plans.length &&
        plans[index]!.tool?.effectClass !== "write"
      ) {
        readGroup.push(plans[index]!);
        index += 1;
      }
      // Share only identical, validated workspace lookups inside this one
      // concurrent read group. Every call already passed its own policy hook.
      // Commands and verification always execute, even if their text repeats.
      const pending = new Map<string, Promise<PlannedToolExecution>>();
      const groupResults = await Promise.all(
        readGroup.map(async (plan) => {
          if (
            plan.tool?.effectClass !== "read" ||
            !plan.parsedArguments ||
            !["code.read", "code.lookup", "code.glob", "code.grep"].includes(
              plan.tool.name,
            )
          ) {
            return execute(plan);
          }
          const key = stableJson([plan.tool.name, plan.parsedArguments]);
          const earlier = pending.get(key);
          if (!earlier) {
            const started = execute(plan);
            pending.set(key, started);
            return started;
          }
          const first = await earlier;
          if (
            !first.result ||
            first.result.status === "error" ||
            first.dedupShortCircuited ||
            first.result.citations?.length ||
            first.result.images?.length
          )
            return execute(plan);
          return {
            ...plan,
            durationMs: 0,
            dedupShortCircuited: true,
            result: {
              ...first.result,
              content:
                "[Identical read already returned earlier in this batch.]",
            },
          };
        }),
      );
      for (const done of groupResults) {
        completedPlans.push(
          await applyReadWriteCacheUpdate(dependencies, context, done, round),
        );
      }
    }
  } else {
    for (const plan of plans) {
      checkCancelled(signal);
      assertWithinWallClock(context);
      const done = await execute(plan);
      completedPlans.push(
        await applyReadWriteCacheUpdate(dependencies, context, done, round),
      );
    }
  }
  context.earlyLookups?.discard();
  context.earlyLookups = undefined;
  checkCancelled(signal);
  assertWithinWallClock(context);
  for (const plan of completedPlans) {
    const raw = plan.result;
    if (!raw) {
      throw new ChatLoopFailureError(
        "tool_result_missing",
        "Tool execution ended without a result.",
      );
    }
    const tool = plan.tool;
    if (
      (tool?.name === "web.search" || tool?.name === "web.fetch") &&
      raw.status !== "error"
    ) {
      context.webEvidenceUsed = true;
    }
    const repeatReadNote = plan.repeatReadNote ?? "";
    const repeatLoopOverrideContent = plan.repeatLoopOverrideContent;
    const resultClassification =
      tool?.deriveResultClassification(raw) ?? raw.classification ?? "internal";
    for (const citation of raw.citations ?? []) {
      assertTrustedCitation(citation);
      if (citation.permissionStatus !== "active") {
        throw new ChatLoopFailureError(
          "citation_permission_invalid",
          "A citation lost its active permission before completion.",
        );
      }
      const existingIndex = context.citations.findIndex(
        (existing) => existing.sourceId === citation.sourceId,
      );
      if (existingIndex >= 0) {
        context.citations.splice(existingIndex, 1, citation);
      } else {
        context.citations.push(citation);
      }
    }
    for (const locator of raw.artifactLocators ?? []) {
      assertChatRunArtifactLocatorV1(locator);
      if (
        context.artifactLocators.length < MAX_RUN_ARTIFACTS &&
        !context.artifactLocators.some(
          (existing) => stableJson(existing) === stableJson(locator),
        )
      ) {
        context.artifactLocators.push(locator);
      }
    }
    const images = normaliseToolImages(raw.images);
    if (images.length > 0) {
      context.toolResultImages.set(plan.call.id, images);
    }
    const maxCallBytes =
      tool?.maxResultBytes ?? dependencies.policy.limits.maxResultBytesPerCall;
    const imageMetadataNote =
      images.length > 0 ? formatImageMetadataNote(images) : undefined;
    const resultSuffix = [imageMetadataNote, repeatReadNote]
      .filter((part): part is string => Boolean(part))
      .join("");
    const baseContent = repeatLoopOverrideContent ?? raw.content;
    const bounded = resultSuffix
      ? boundedToolResultWithSuffix(baseContent, resultSuffix, maxCallBytes)
      : boundedToolResult(baseContent, maxCallBytes);
    const result: CanonicalMessage = {
      content: [
        {
          content: bounded.content,
          name: plan.call.name,
          status: raw.status ?? "success",
          toolCallId: plan.call.id,
          truncated: bounded.truncated,
          type: "tool_result",
        },
      ],
      id: `tool_${sha256(`${context.runId}:${plan.call.id}`).slice(0, 32)}`,
      role: "tool",
      sourceTrust: "external",
    };
    const resultBytes = Buffer.byteLength(bounded.content, "utf8");
    if (
      context.budget.resultBytes + resultBytes >
      dependencies.policy.limits.maxToolResultBytes
    ) {
      throw new ChatLoopFailureError(
        "tool_result_budget",
        "The chat loop reached its tool-result budget.",
      );
    }
    context.budget = {
      ...context.budget,
      resultBytes: context.budget.resultBytes + resultBytes,
    };
    const failed = raw.status === "error" || plan.errorCode !== undefined;
    const durationMs = plan.durationMs ?? 0;
    const sourceLocators = (raw.citations ?? []).map((citation) => ({
      checksum: citation.checksum,
      displayLocator: citation.locator,
      kind:
        citation.citationClass === "search" ||
        citation.citationClass === "fetch"
          ? ("public_web" as const)
          : ("workspace" as const),
      sourceId: citation.sourceId,
      versionId: citation.versionId,
    }));
    context.toolExecutionDurationMs += durationMs;
    context.classification = maxClassification(
      context.classification,
      resultClassification,
    );
    const resultHash = sha256(stableJson(result));
    dependencies.founderState.transaction((transaction) => {
      if (tool) {
        dependencies.taskEvents.appendInTransaction(
          transaction,
          context.input.session,
          failed
            ? {
                contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
                idempotencyKey: taskLedgerKey(
                  context.runId,
                  `${round}-${plan.call.id}-failed`,
                ),
                occurredAt: dependencies.now().toISOString(),
                payload: {
                  errorCode: plan.errorCode ?? "tool_reported_error",
                  kind: "tool.failed",
                  toolCallId: plan.call.id,
                },
                taskId: context.input.taskId,
                type: "tool.failed",
              }
            : {
                contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
                idempotencyKey: taskLedgerKey(
                  context.runId,
                  `${round}-${plan.call.id}-completed`,
                ),
                occurredAt: dependencies.now().toISOString(),
                payload: {
                  kind: "tool.completed",
                  resultHash,
                  toolCallId: plan.call.id,
                },
                taskId: context.input.taskId,
                type: "tool.completed",
              },
        );
      }
      dependencies.policy.runStore.appendInTransaction(transaction, {
        budget: context.budget,
        conversationId: context.input.request.conversationId,
        idempotencyKey: loopLedgerKey(
          context.runId,
          round,
          `tool-${plan.call.id}-terminal`,
        ),
        occurredAt: dependencies.now().toISOString(),
        payload: failed
          ? {
              durationMs,
              errorCode: plan.errorCode ?? "tool_reported_error",
              kind: "tool.failed",
              result,
              resultClassification,
              resultHash,
              sourceLocators,
            }
          : {
              durationMs,
              kind: "tool.completed",
              result,
              resultClassification,
              resultHash,
              sourceLocators,
            },
        round,
        runId: context.runId,
        scope: context.input.session.scope,
        state: "tool_execution",
        taskId: context.input.taskId,
        type: failed ? "tool.failed" : "tool.completed",
      });
    });
    if (dependencies.hooks?.hasPostToolUse) {
      await dependencies.hooks.runPostToolUse(
        {
          ...(plan.parsedArguments
            ? { argumentsValue: plan.parsedArguments }
            : {}),
          classification: resultClassification,
          conversationId: context.input.request.conversationId,
          durationMs,
          ...(plan.toolEffectClass
            ? { effectClass: plan.toolEffectClass }
            : {}),
          ...(plan.errorCode ? { errorCode: plan.errorCode } : {}),
          result: {
            ...raw,
            content: bounded.content,
            status: raw.status ?? "success",
          },
          round,
          runId: context.runId,
          status: failed ? "error" : "success",
          taskId: context.input.taskId,
          toolCallId: plan.call.id,
          toolName: plan.call.name,
        },
        signal,
      );
    }
    yield dependencies.createStreamEvent({
      conversationId: context.input.request.conversationId,
      occurredAt: dependencies.now().toISOString(),
      requestId: context.requestId,
      sequence: context.sequence++,
      taskId: context.input.taskId,
      toolProgress: {
        label: tool?.label ?? "Checked unavailable capability…",
        phase: "completed",
        round,
      },
      type: "chat.tool_progress",
    });
  }
  dependencies.policy.runStore.append({
    budget: context.budget,
    conversationId: context.input.request.conversationId,
    idempotencyKey: loopLedgerKey(context.runId, round, "results-ready"),
    occurredAt: dependencies.now().toISOString(),
    payload: { kind: "round.results_ready" },
    round,
    runId: context.runId,
    scope: context.input.session.scope,
    state: "tool_results_ready",
    taskId: context.input.taskId,
    type: "round.results_ready",
  });
}

function createFixtureToolRegistry(
  config: Readonly<NormalisedFixtureChatLoopConfigurationV1>,
  limits: ChatLoopLimitsV1,
): TrustedChatToolRegistryV1 {
  const entries = (
    context: ChatToolEligibilityContextV1,
  ): readonly TrustedChatToolV1[] => {
    const enabled = new Set(config.enabledTools);
    const tools: TrustedChatToolV1[] = [];
    if (enabled.has("fixture.lookup")) {
      tools.push({
        applicableClassifications: ALL_DATA_CLASSIFICATIONS,
        cancellation: "abort_signal",
        definition: lookupDefinition(),
        deriveResultClassification: (record) =>
          record.classification ?? "internal",
        effectClass: "read",
        isEligible: ({ round }) => round <= config.lookupAvailableThroughRound,
        label: "Checking fixture information…",
        maxResultBytes: limits.maxResultBytesPerCall,
        name: "fixture.lookup",
        execute: async (argumentsValue, signal) => {
          await waitForFixture(config.toolDelayMs, signal);
          const query = stringArgument(argumentsValue, "query")
            .trim()
            .toLowerCase();
          return (
            config.lookup[query] ?? {
              classification: "internal",
              content: "No deterministic fixture record matched that query.",
              status: "error",
            }
          );
        },
      });
    }
    if (enabled.has("fixture.calculate")) {
      tools.push({
        applicableClassifications: ALL_DATA_CLASSIFICATIONS,
        cancellation: "abort_signal",
        definition: calculateDefinition(),
        deriveResultClassification: (record) =>
          record.classification ?? "internal",
        effectClass: "read",
        isEligible: ({ round }) =>
          round <= config.calculateAvailableThroughRound,
        label: "Calculating fixture value…",
        maxResultBytes: limits.maxResultBytesPerCall,
        name: "fixture.calculate",
        execute: async (argumentsValue, signal) => {
          await waitForFixture(config.toolDelayMs, signal);
          const left = numberArgument(argumentsValue, "left");
          const right = numberArgument(argumentsValue, "right");
          const operation = stringArgument(argumentsValue, "operation");
          return {
            classification: "internal",
            content: String(operation === "add" ? left + right : left * right),
            status: "success",
          };
        },
      });
    }
    return Object.freeze(
      tools
        .filter(
          (tool) =>
            tool.applicableClassifications.includes(context.classification) &&
            tool.isEligible(context),
        )
        .map((tool) => Object.freeze(tool)),
    );
  };
  return Object.freeze({
    entries,
    get: (context: ChatToolEligibilityContextV1, name: string) =>
      entries(context).find((tool) => tool.name === name),
  });
}

/** Fresh definition snapshots prevent a provider from mutating trusted registry state. */
function lookupDefinition(): ModelToolDefinition {
  return {
    description:
      "Look up a deterministic, read-only fixture record by a short query.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        query: { maxLength: 128, minLength: 1, type: "string" },
      },
      required: ["query"],
      type: "object",
    },
    name: "fixture.lookup",
  };
}

/** Fresh definition snapshots prevent a provider from mutating trusted registry state. */
function calculateDefinition(): ModelToolDefinition {
  return {
    description: "Perform one deterministic read-only fixture calculation.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        left: { maximum: 1_000_000, minimum: -1_000_000, type: "number" },
        operation: { enum: ["add", "multiply"], type: "string" },
        right: { maximum: 1_000_000, minimum: -1_000_000, type: "number" },
      },
      required: ["left", "operation", "right"],
      type: "object",
    },
    name: "fixture.calculate",
  };
}

function normaliseFixtureConfiguration(
  input: FixtureChatLoopConfigurationV1,
): Readonly<NormalisedFixtureChatLoopConfigurationV1> {
  const lookup: Record<string, FixtureToolRecordV1> = {
    "project code": {
      classification: "internal",
      content: "WILLOW-27",
      status: "success",
    },
    project: {
      classification: "internal",
      content: "WILLOW-27",
      status: "success",
    },
    status: { classification: "internal", content: "amber", status: "success" },
  };
  for (const [key, record] of Object.entries(input.lookup ?? {})) {
    if (
      key.trim().length === 0 ||
      key.length > 128 ||
      !record ||
      typeof record.content !== "string" ||
      record.content.length >
        DEFAULT_CHAT_LOOP_LIMITS_V1.maxResultBytesPerCall ||
      (record.status !== undefined &&
        record.status !== "success" &&
        record.status !== "error") ||
      (record.classification !== undefined &&
        !(record.classification in CLASSIFICATION_ORDER))
    ) {
      throw new TypeError("Fixture lookup record is invalid.");
    }
    lookup[key.trim().toLowerCase()] = {
      classification: record.classification ?? "internal",
      content: record.content,
      ...(record.images ? { images: normaliseToolImages(record.images) } : {}),
      status: record.status ?? "success",
    };
  }
  const enabledTools = input.enabledTools ?? [
    "fixture.lookup",
    "fixture.calculate",
  ];
  if (
    !Array.isArray(enabledTools) ||
    enabledTools.some(
      (tool) => tool !== "fixture.lookup" && tool !== "fixture.calculate",
    ) ||
    new Set(enabledTools).size !== enabledTools.length
  ) {
    throw new TypeError("Fixture tool policy is invalid.");
  }
  const availability = (
    value: number | undefined,
    fallback: number,
    label: string,
  ): number => {
    const actual = value ?? fallback;
    if (!Number.isSafeInteger(actual) || actual < 0 || actual > 1_000) {
      throw new TypeError(`${label} is invalid.`);
    }
    return actual;
  };
  const toolDelayMs = input.toolDelayMs ?? 0;
  if (
    !Number.isSafeInteger(toolDelayMs) ||
    toolDelayMs < 0 ||
    toolDelayMs > 5_000
  ) {
    throw new TypeError("Fixture tool delay is invalid.");
  }
  if (
    input.parallelToolCalls !== undefined &&
    typeof input.parallelToolCalls !== "boolean"
  ) {
    throw new TypeError("Fixture parallel tool policy is invalid.");
  }
  if (
    input.interruptAfterToolStarted !== undefined &&
    typeof input.interruptAfterToolStarted !== "boolean"
  ) {
    throw new TypeError("Fixture interruption policy is invalid.");
  }
  if (
    input.interruptAfterToolResults !== undefined &&
    typeof input.interruptAfterToolResults !== "boolean"
  ) {
    throw new TypeError("Fixture interruption policy is invalid.");
  }
  return Object.freeze({
    calculateAvailableThroughRound: availability(
      input.calculateAvailableThroughRound,
      1_000,
      "Fixture calculation availability",
    ),
    enabledTools: Object.freeze([...enabledTools]),
    interruptAfterToolStarted: input.interruptAfterToolStarted === true,
    interruptAfterToolResults: input.interruptAfterToolResults === true,
    lookup: Object.freeze(lookup),
    lookupAvailableThroughRound: availability(
      input.lookupAvailableThroughRound,
      1_000,
      "Fixture lookup availability",
    ),
    parallelToolCalls: input.parallelToolCalls !== false,
    toolDelayMs,
  });
}

const READ_ONLY_SIMPLE_COMMAND_RE =
  /^(?:ls|cat|head|tail|rg|grep|pwd|wc|stat|echo|tree)\b/u;
const READ_ONLY_GIT_SUBCOMMAND_RE =
  /^git(?:\s+-C\s+\S+)?\s+(?:status|log|diff|show|rev-parse)\b/u;
const READ_ONLY_GIT_BRANCH_RE =
  /^git(?:\s+-C\s+\S+)?\s+branch(?:\s+(?:--show-current|-a|--all|-r|--remotes|-v|-vv|--list|--contains\b.*))?$/u;
const READ_ONLY_FIND_RE = /^find\b(?!.*\s-(?:delete|exec|execdir|ok|okdir)\b)/u;
const READ_ONLY_SED_RE = /^sed\s+-n\b(?!.*\s-i\b)/u;
const READ_ONLY_CHECK_OR_TEST_SEGMENT_RE =
  /^(?:(?:corepack\s+)?(?:pnpm|npm|yarn|bun)\s+(?:(?:--filter\s+\S+\s+|-[A-Za-z0-9-]+\s+)*)(?:test|typecheck|lint|vitest|jest|tsc|run\s+(?:test|typecheck|lint|check|verify)|exec\s+(?:tsc|vitest|jest|eslint|prettier\s+--check))\b|(?:npx\s+)?(?:tsc|vitest|jest|eslint|pytest|mypy|ruff\s+check|flake8|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|node\s+--test|prettier\s+--check)\b)/u;
const MUTATING_CHECK_FLAG_RE =
  /(?:^|\s)(?:--fix|--write|--update|--update-snapshots|-u|-i|--in-place)\b/u;

const READ_PATH_ARG_KEYS = ["path", "filePath", "file"] as const;
const WRITE_PATH_ARG_KEYS = [
  "path",
  "filePath",
  "file",
  "from",
  "source",
  "sourcePath",
  "oldPath",
  "to",
  "destination",
  "destinationPath",
  "targetPath",
  "newPath",
] as const;

function normaliseTrackedFilePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let normalised = trimmed.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/");
  while (normalised.startsWith("./")) {
    normalised = normalised.slice(2);
  }
  return normalised || undefined;
}

function extractPrimaryReadPath(
  args: JsonObject | undefined,
): string | undefined {
  if (!args) return undefined;
  for (const key of READ_PATH_ARG_KEYS) {
    const normalised = normaliseTrackedFilePath(args[key]);
    if (normalised) return normalised;
  }
  return undefined;
}

function extractTouchedFilePaths(
  args: JsonObject | undefined,
): readonly string[] {
  if (!args) return [];
  const paths = new Set<string>();
  for (const key of WRITE_PATH_ARG_KEYS) {
    const normalised = normaliseTrackedFilePath(args[key]);
    if (normalised) paths.add(normalised);
  }
  return [...paths];
}

function buildReadSignature(toolName: string, args: JsonObject): string {
  if (toolName !== "code.read") {
    return `${toolName}:${stableJson(args)}`;
  }
  const normalisedArgs: Record<string, unknown> = { ...args };
  for (const key of READ_PATH_ARG_KEYS) {
    if (key in normalisedArgs) {
      const normalised = normaliseTrackedFilePath(normalisedArgs[key]);
      if (normalised) normalisedArgs[key] = normalised;
    }
  }
  return `${toolName}:${stableJson(normalisedArgs)}`;
}

function invalidateTrackedPaths(
  cache: Map<string, RecentReadCallEntry> | undefined,
  paths: readonly string[],
): void {
  if (!cache || cache.size === 0 || paths.length === 0) return;
  const target = new Set(paths);
  for (const [key, entry] of cache.entries()) {
    if (entry.path !== undefined && target.has(entry.path)) {
      cache.delete(key);
    }
  }
}

function invalidateNonCodeReadEntries(
  cache: Map<string, RecentReadCallEntry> | undefined,
): void {
  if (!cache || cache.size === 0) return;
  for (const [key, entry] of cache.entries()) {
    if (entry.toolName !== "code.read") {
      cache.delete(key);
    }
  }
}

const SHORT_CONTENT_HASH_LENGTH = 16;
const MAX_HASHABLE_FILE_BYTES = 4 * 1024 * 1024;
const HEADER_SHA256_RE = /\[sha256:([0-9a-f]{8,64})\]/iu;

function normaliseContentHash(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .replace(/^sha256:/iu, "")
    .toLowerCase();
  return cleaned.length > 0 ? cleaned : undefined;
}

function contentHashesMatch(expected: string, current: string): boolean {
  if (expected === current) return true;
  if (/^[0-9a-f]{8,64}$/u.test(expected) && /^[0-9a-f]{8,64}$/u.test(current)) {
    return expected.startsWith(current) || current.startsWith(expected);
  }
  return false;
}

function extractContentHashFromReadResult(
  raw: FixtureToolRecordV1,
): string | undefined {
  const explicit = normaliseContentHash(raw.contentHash);
  if (explicit) return explicit;
  const firstLine = raw.content.split(/\r?\n/u, 1)[0] ?? "";
  const match = HEADER_SHA256_RE.exec(firstLine);
  return match ? normaliseContentHash(match[1]) : undefined;
}

async function computeDiskFileContentHash(
  filePath: string,
  workspaceRoot?: string,
): Promise<string | undefined> {
  if (!filePath || filePath.includes("\0")) return undefined;
  try {
    let targetPath: string;
    if (workspaceRoot && !isAbsolute(filePath)) {
      const realRoot = await realpath(workspaceRoot);
      const candidate = resolve(realRoot, filePath);
      const realTarget = await realpath(candidate);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        return undefined;
      }
      targetPath = realTarget;
    } else if (isAbsolute(filePath)) {
      targetPath = await realpath(filePath);
    } else {
      return undefined;
    }
    const info = await stat(targetPath);
    if (!info.isFile() || info.size > MAX_HASHABLE_FILE_BYTES) {
      return undefined;
    }
    const bytes = await readFile(targetPath);
    return createHash("sha256")
      .update(bytes)
      .digest("hex")
      .slice(0, SHORT_CONTENT_HASH_LENGTH);
  } catch {
    return undefined;
  }
}

async function resolveCurrentFileContentHash(
  dependencies: BoundedChatLoopDependenciesV1,
  trackedPath: string | undefined,
  args: JsonObject | undefined,
  resolvedPath: string | undefined,
): Promise<string | undefined> {
  const hashHook =
    dependencies.getFileContentHash ?? dependencies.policy.getFileContentHash;
  if (hashHook) {
    if (!trackedPath) return undefined;
    try {
      const value = await hashHook(trackedPath, args);
      return normaliseContentHash(value);
    } catch {
      return undefined;
    }
  }
  if (resolvedPath && isAbsolute(resolvedPath)) {
    return computeDiskFileContentHash(resolvedPath);
  }
  const workspaceRoot =
    dependencies.workspaceRoot ?? dependencies.policy.workspaceRoot;
  if (workspaceRoot && trackedPath) {
    return computeDiskFileContentHash(trackedPath, workspaceRoot);
  }
  if (trackedPath && isAbsolute(trackedPath)) {
    return computeDiskFileContentHash(trackedPath);
  }
  return undefined;
}

async function applyReadWriteCacheUpdate(
  dependencies: BoundedChatLoopDependenciesV1,
  context: LoopRunContext,
  plan: PlannedToolExecution,
  round: number,
): Promise<PlannedToolExecution> {
  const raw = plan.result;
  const tool = plan.tool;
  if (!raw || !tool) return plan;
  const isReadOnlyShell =
    tool.name === "code.run" &&
    isReadOnlyInspectionCommand(plan.parsedArguments?.["command"]);
  const isCheckOrTestShell =
    tool.name === "code.run" &&
    !isReadOnlyShell &&
    isReadOnlyCheckOrTestCommand(plan.parsedArguments?.["command"]);
  if (tool.effectClass === "write" && !isReadOnlyShell) {
    if (tool.name === "code.test" || isCheckOrTestShell) {
      invalidateNonCodeReadEntries(context.recentReadCalls);
    } else {
      const hasRawPatch =
        typeof plan.parsedArguments?.["patch"] === "string" &&
        plan.parsedArguments["patch"].trim().length > 0;
      const touchedPaths = hasRawPatch
        ? []
        : extractTouchedFilePaths(plan.parsedArguments);
      if (touchedPaths.length > 0) {
        invalidateTrackedPaths(context.recentReadCalls, touchedPaths);
        invalidateNonCodeReadEntries(context.recentReadCalls);
      } else {
        context.recentReadCalls?.clear();
      }
    }
    return plan;
  }
  if (
    (tool.effectClass === "read" || isReadOnlyShell) &&
    raw.status !== "error" &&
    plan.parsedArguments
  ) {
    context.recentReadCalls ??= new Map();
    const readKey = buildReadSignature(tool.name, plan.parsedArguments);
    const previous = context.recentReadCalls.get(readKey);
    const resultClassification =
      tool.deriveResultClassification(raw) ?? raw.classification ?? "internal";
    const trackedPath = extractPrimaryReadPath(plan.parsedArguments);
    if (plan.dedupShortCircuited && previous) {
      context.recentReadCalls.set(readKey, {
        ...previous,
        count: previous.count + 1,
      });
      return plan;
    }
    if (tool.name === "code.read") {
      const resolvedPath =
        typeof raw.resolvedPath === "string" && isAbsolute(raw.resolvedPath)
          ? raw.resolvedPath
          : undefined;
      const contentHash =
        extractContentHashFromReadResult(raw) ??
        (await resolveCurrentFileContentHash(
          dependencies,
          trackedPath,
          plan.parsedArguments,
          resolvedPath,
        ));
      context.recentReadCalls.set(readKey, {
        classification: resultClassification,
        ...(contentHash ? { contentHash } : {}),
        count: 1,
        lastRound: round,
        ...(trackedPath ? { path: trackedPath } : {}),
        ...(resolvedPath ? { resolvedPath } : {}),
        toolName: tool.name,
      });
      return plan;
    }
    const repeatCount = (previous?.count ?? 0) + 1;
    context.recentReadCalls.set(readKey, {
      classification: resultClassification,
      count: repeatCount,
      lastRound: round,
      ...(trackedPath ? { path: trackedPath } : {}),
      toolName: tool.name,
    });
    if (repeatCount === 3) {
      return {
        ...plan,
        repeatReadNote: `\n\n[Note: You have already run this exact ${tool.name} call ${repeatCount} times in this run with no edits in between. Proceed directly to editing or running checks instead of re-reading.]`,
      };
    }
    if (repeatCount >= 4) {
      return {
        ...plan,
        repeatLoopOverrideContent: `[Loop guard: You have already run this exact ${tool.name} call ${repeatCount} times in this run with no edits in between. The contents have not changed. Do NOT call ${tool.name} with these arguments again — proceed directly to writing code edits or running build/test verification now.]`,
      };
    }
  }
  return plan;
}

/**
 * True when a `code.run` shell command only inspects files or git state, so
 * repeated status checks do not reset the identical-read loop guard.
 */
function isReadOnlyInspectionCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || /[><`]|\$\(/u.test(trimmed)) return false;
  const segments = trimmed
    .split(/(?:\s*&&\s*|\s*;\s*|\s*\|\s*)/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) =>
      READ_ONLY_SIMPLE_COMMAND_RE.test(segment) ||
      READ_ONLY_GIT_SUBCOMMAND_RE.test(segment) ||
      READ_ONLY_GIT_BRANCH_RE.test(segment) ||
      READ_ONLY_FIND_RE.test(segment) ||
      READ_ONLY_SED_RE.test(segment),
  );
}

/**
 * True when a `code.run` shell command only runs read-only inspection,
 * typechecking, linting, or tests without file-mutating flags/redirections.
 */
function isReadOnlyCheckOrTestCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (
    !trimmed ||
    /[><`]|\$\(/u.test(trimmed) ||
    MUTATING_CHECK_FLAG_RE.test(trimmed)
  ) {
    return false;
  }
  const segments = trimmed
    .split(/(?:\s*&&\s*|\s*;\s*|\s*\|\s*)/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) =>
      READ_ONLY_SIMPLE_COMMAND_RE.test(segment) ||
      READ_ONLY_GIT_SUBCOMMAND_RE.test(segment) ||
      READ_ONLY_GIT_BRANCH_RE.test(segment) ||
      READ_ONLY_FIND_RE.test(segment) ||
      READ_ONLY_SED_RE.test(segment) ||
      READ_ONLY_CHECK_OR_TEST_SEGMENT_RE.test(segment),
  );
}
