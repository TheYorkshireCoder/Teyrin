import { wantsProductPicksV1 } from "./answer-cards.js";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { wantsVisualReview } from "./computer-intent.js";
import type * as ChatRuntimeModule from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type * as ContractsModule from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  JsonObject,
  ModelRequest,
  ModelRequirements,
  ModelToolCallContentBlock,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

const { decodeModelRouteChoiceV1 } = createRequire(__filename)(
  "@teyrin/contracts",
) as typeof ContractsModule;
import type * as FounderStateModule from "@teyrin/founder-state" with {
  "resolution-mode": "import",
};
import type * as ModelFabricModule from "@teyrin/model-fabric" with {
  "resolution-mode": "import",
};
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};
import {
  type ApprovalResourceScopeV1,
  computeApprovalPayloadHash,
} from "./approval-grants.js";
import type { ToolWriteRequestV1 } from "./connector-tools.js";
import {
  type FounderRouteProviderId,
  type RuntimeProviderDefinition,
  isFounderRouteProviderId,
  isLocalCliProviderId,
  localCliDisplayNameFor,
} from "./local-cli-providers.js";
import {
  type AutoRoutingModeV1,
  type AvailableModelV1,
  type RouteTableV1,
  type TaskKindV1,
  classifyTask,
  inferModelTier,
  isAggregatorOrProxyRoute,
  isCandidateCooledDown,
  isDirectStrongCloudCodingModel,
  isFreeAggregatorVariant,
  isPlanEverydayModel,
  isPlanOverflowModel,
  isSmallLocalModel,
  isWebsiteReviewRequest,
  orderCandidates,
} from "./model-routes.js";
import { conversationWantsComputerControl } from "./computer-intent.js";
import type {
  OrchestrationAgentActivityViewV1,
  OrchestrationStageViewV1,
  OrchestrationSummaryViewV1,
} from "./orchestrator-runtime.js";
import {
  TASK_ROUTE_V1_VERSION,
  type TaskRouteDecisionV1,
  type TaskRouteDomainV1,
  type TaskRouteModeV1,
  type TaskRouteStageV1,
  type TaskRouteTopologyV1,
  type TaskRouteWalletHintV1,
} from "./task-router.js";
import type { ToolApproverV1 } from "./tool-approval.js";
import {
  type ToolProfileRecentMessageV1,
  analyzeConversationTurnIntent,
} from "./tool-profiles.js";
import type { LocalEmbeddingModelV1 } from "./workspace-file-runtime.js";
import {
  type ProviderTrustRouteConfigV1,
  inferCloudProviderIdFromModel,
  isLowerTrustCloudModelOrProvider,
  isRecord,
} from "./founder-runtime-helpers.js";

export {
  type ProviderTrustRouteConfigV1,
  inferCloudProviderIdFromModel,
  isLowerTrustCloudModelOrProvider,
};
import {
  EMBEDDING_DISCOVERY_TTL_MS,
  type FounderChatModeV1,
  MAX_REVIEW_MODELS_PER_PROVIDER,
  type NativeCliApprovalBridgeContextV1,
  type PersistedExtendedChatRunMetadataV1,
  VALID_ORCHESTRATION_STAGES,
} from "./founder-runtime-types.js";

/**
 * Orders enabled models strongest first.
 *
 * There is no benchmark record for an arbitrary catalogue model, so capability
 * is inferred from what the provider charges to generate with it: price tracks
 * model size closely enough within one broker to beat picking arbitrarily, and
 * it is stated here as the proxy it is rather than presented as a score.
 *
 * Ties break on the identifier so a given selection always produces the same
 * board, which is what makes two runs comparable.
 */
/**
 * The underlying model behind a route identifier.
 *
 * OpenRouter offers the same model under suffixed variants — `:free`,
 * `:beta`, `:nitro`, a dated snapshot — and reaching one model two ways is one
 * opinion. Treating the variants as separate families would let a single model
 * agreeing with itself be reported as cross-family corroboration, which is the
 * exact claim the review board exists to earn.
 */
export function canonicalModelFamily(modelId: string): string {
  const withoutVariant = modelId.split(":")[0] ?? modelId;
  return withoutVariant
    .toLocaleLowerCase()
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest|preview|beta)$/u, "");
}

export function rankReviewModels(
  models: readonly {
    readonly completionPerMillionTokens?: number;
    readonly modelId: string;
  }[],
): readonly string[] {
  return [...models]
    .sort((left, right) => {
      const leftKnown =
        left.completionPerMillionTokens !== undefined &&
        Number.isFinite(left.completionPerMillionTokens);
      const rightKnown =
        right.completionPerMillionTokens !== undefined &&
        Number.isFinite(right.completionPerMillionTokens);
      if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
      if (leftKnown && rightKnown) {
        const diff =
          right.completionPerMillionTokens! - left.completionPerMillionTokens!;
        if (diff !== 0) return diff;
      }
      return left.modelId < right.modelId ? -1 : 1;
    })
    .map((model) => model.modelId);
}

export function selectReviewModels(
  models: readonly {
    readonly completionPerMillionTokens?: number;
    readonly modelId: string;
  }[],
  preferredModel?: string,
): readonly string[] {
  const ranked = rankReviewModels(models);
  const ordered =
    preferredModel && ranked.includes(preferredModel)
      ? [preferredModel, ...ranked.filter((model) => model !== preferredModel)]
      : ranked;
  const seenFamilies = new Set<string>();
  return ordered
    .filter((model) => {
      const family = canonicalModelFamily(model);
      if (seenFamilies.has(family)) return false;
      seenFamilies.add(family);
      return true;
    })
    .slice(0, MAX_REVIEW_MODELS_PER_PROVIDER);
}

/**
 * The first installed Ollama embedding model, looked up at most every ten
 * minutes. Discovery and embedding are loopback only.
 */
export function localEmbeddingModel(
  discover: typeof ModelFabricModule.discoverOllamaModels,
  embeddingModels: typeof ModelFabricModule.ollamaEmbeddingModels,
  embed: typeof ModelFabricModule.embedWithOllama,
): () => Promise<LocalEmbeddingModelV1 | undefined> {
  let cached: { at: number; value?: LocalEmbeddingModelV1 } | undefined;
  return async () => {
    if (cached && Date.now() - cached.at < EMBEDDING_DISCOVERY_TTL_MS)
      return cached.value;
    let value: LocalEmbeddingModelV1 | undefined;
    try {
      const [model] = embeddingModels(
        await discover((url, init) =>
          fetch(url, { ...init, signal: AbortSignal.timeout(2_000) }),
        ),
      );
      value = model
        ? {
            embed: (texts, signal) =>
              embed(model.name, texts, signal ? { signal } : {}),
            model: model.name,
          }
        : undefined;
    } catch {
      value = undefined;
    }
    cached = { at: Date.now(), ...(value ? { value } : {}) };
    return value;
  };
}

/** The error's class only: background failures can carry provider text. */
export function backgroundErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

type ApprovedRouteChoiceV1 =
  | "auto"
  | "auto:balanced"
  | "auto:custom"
  | "auto:economy"
  | "auto:local"
  | "auto:maximum"
  | FounderRouteProviderId;

export function retryRouteId(value: string): ApprovedRouteChoiceV1 {
  const decoded = decodeModelRouteChoiceV1(value, {
    label: "Chat provider route",
  });
  if (decoded.kind === "provider") {
    if (!isFounderRouteProviderId(decoded.providerId)) {
      throw new TypeError("That provider is not an approved route.");
    }
    return decoded.providerId;
  }
  return decoded.raw as ApprovedRouteChoiceV1;
}

export function scheduledApprovedRoute(routeId: string): ApprovedRouteChoiceV1 {
  const decoded = decodeModelRouteChoiceV1(routeId, {
    label: "Schedule model route",
  });
  if (decoded.kind === "provider") {
    if (!isFounderRouteProviderId(decoded.providerId)) {
      throw new TypeError("That provider is not an approved route.");
    }
    return decoded.providerId;
  }
  return decoded.raw as ApprovedRouteChoiceV1;
}

export function summarizeScheduledOutput(text: string): string | undefined {
  const normalized = text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > 4_000
    ? `${normalized.slice(0, 3_999)}…`
    : normalized;
}

/**
 * Orders candidate models for cheap background work (checkpoints, memory
 * proposals): the owner's configured `"quick"` route first (when configured),
 * followed by all remaining models ordered from lowest known price per million
 * tokens (local Ollama = $0) upwards, breaking ties with quick-model heuristics.
 */
export function orderBackgroundRouteCandidates(
  available: readonly AvailableModelV1[],
  configured: readonly RuntimeProviderDefinition[],
  routeTable: RouteTableV1,
  options?: { readonly preferFastCloud?: boolean },
): readonly AvailableModelV1[] {
  const providerById = new Map(
    configured.map((definition) => [definition.id, definition]),
  );
  const quickOrder = orderCandidates("quick", available, {});
  const quickRank = new Map(
    quickOrder.map((candidate, index) => [
      `${candidate.providerId}:${candidate.model}`,
      index,
    ]),
  );
  const effectivePrice = (candidate: AvailableModelV1): number => {
    if (candidate.providerId === "ollama") {
      return options?.preferFastCloud ? Number.MAX_SAFE_INTEGER : 0;
    }
    const prompt = candidate.promptPerMillionTokens;
    const completion = candidate.completionPerMillionTokens;
    if (
      typeof prompt === "number" &&
      Number.isFinite(prompt) &&
      prompt >= 0 &&
      typeof completion === "number" &&
      Number.isFinite(completion) &&
      completion >= 0
    ) {
      return prompt + completion;
    }
    if (prompt !== undefined || completion !== undefined) {
      return Number.POSITIVE_INFINITY;
    }
    const ceiling = providerById.get(
      candidate.providerId as FounderRouteProviderId,
    )?.scheduledPricingCeilingUsdCentsPerMillionTokens;
    if (
      typeof ceiling === "number" &&
      Number.isFinite(ceiling) &&
      ceiling >= 0
    ) {
      return (ceiling / 100) * 2;
    }
    return Number.POSITIVE_INFINITY;
  };

  const cheapest = [...available].sort((left, right) => {
    const byPrice = effectivePrice(left) - effectivePrice(right);
    if (Number.isFinite(byPrice) && byPrice !== 0) return byPrice;
    if (
      !Number.isFinite(effectivePrice(left)) &&
      Number.isFinite(effectivePrice(right))
    ) {
      return 1;
    }
    if (
      Number.isFinite(effectivePrice(left)) &&
      !Number.isFinite(effectivePrice(right))
    ) {
      return -1;
    }
    // Background jobs leave the plan's paid allowance for the person's chats.
    const overflowFirst =
      Number(isPlanOverflowModel(right)) - Number(isPlanOverflowModel(left));
    if (
      overflowFirst !== 0 &&
      left.providerId === "teyrin" &&
      right.providerId === "teyrin"
    ) {
      return overflowFirst;
    }
    return (
      (quickRank.get(`${left.providerId}:${left.model}`) ?? 0) -
      (quickRank.get(`${right.providerId}:${right.model}`) ?? 0)
    );
  });

  const preferredQuick = routeTable.quick;
  if (!preferredQuick) return cheapest;
  const chosen = cheapest.find(
    (candidate) =>
      candidate.providerId === preferredQuick.providerId &&
      candidate.model === preferredQuick.model,
  );
  return chosen
    ? [chosen, ...cheapest.filter((candidate) => candidate !== chosen)]
    : cheapest;
}

export function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function parseOllamaBridgeToolCalls(
  rawText: string,
  request: ModelRequest,
  openTag: string,
  closeTag: string,
): readonly ModelToolCallContentBlock[] {
  if (
    !request.tools ||
    request.tools.length === 0 ||
    request.toolChoice === "none"
  ) {
    return [];
  }
  const declaredNames = new Set(request.tools.map((tool) => tool.name));
  const altCloseTag = closeTag.endsWith(">")
    ? `${closeTag.slice(0, -1)}}`
    : closeTag;
  const lines = rawText.split(/\r?\n/u);
  const kept: string[] = [];
  let inFence = false;
  let inToolTag = false;
  for (const line of lines) {
    if (inFence) {
      if (/^\s*```\s*$/u.test(line)) inFence = false;
      continue;
    }
    if (!inToolTag) {
      const trimmed = line.trim();
      if (trimmed.startsWith("```")) {
        if (trimmed.length >= 6 && trimmed.endsWith("```")) continue;
        inFence = true;
        continue;
      }
      if (
        line.includes(openTag) &&
        !line.includes(closeTag) &&
        !line.includes(altCloseTag)
      ) {
        inToolTag = true;
      }
      kept.push(line);
      continue;
    }
    if (line.includes(closeTag) || line.includes(altCloseTag)) {
      inToolTag = false;
    }
    kept.push(line);
  }
  const sanitized = kept.join("\n");
  const closePattern = closeTag.endsWith(">")
    ? `${escapeRegExpLiteral(closeTag.slice(0, -1))}[>}]`
    : escapeRegExpLiteral(closeTag);
  const pattern = new RegExp(
    `${escapeRegExpLiteral(openTag)}([\\s\\S]*?)${closePattern}`,
    "gu",
  );
  const toolCalls: ModelToolCallContentBlock[] = [];
  const reqHash = createHash("sha256")
    .update(request.id, "utf8")
    .digest("hex")
    .slice(0, 48);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sanitized)) !== null) {
    if (request.parallelToolCalls === false && toolCalls.length >= 1) break;
    if (toolCalls.length >= 16) break;
    const rawInner = (match[1] ?? "").trim();
    const fenceMatch = /^```[A-Za-z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/u.exec(
      rawInner,
    );
    const inner = (fenceMatch ? fenceMatch[1]! : rawInner).trim();
    if (!inner) continue;
    let rawName: string | undefined;
    let argumentsJson = "{}";
    try {
      const parsed = JSON.parse(inner) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record["name"] === "string") {
          rawName = record["name"].trim();
          const rawArgs =
            record["arguments"] ?? record["input"] ?? record["args"];
          if (rawArgs === undefined) {
            argumentsJson = "{}";
          } else if (typeof rawArgs === "string") {
            argumentsJson = rawArgs;
          } else {
            argumentsJson = JSON.stringify(rawArgs);
          }
        }
      }
    } catch {
      const nameMatch = /"name"\s*:\s*"([^"]+)"/u.exec(inner);
      if (nameMatch?.[1]) {
        rawName = nameMatch[1].trim();
        argumentsJson = inner;
      }
    }
    if (!rawName || !declaredNames.has(rawName)) continue;
    if (
      typeof request.toolChoice === "object" &&
      request.toolChoice !== null &&
      rawName !== request.toolChoice.name
    ) {
      continue;
    }
    if (Buffer.byteLength(argumentsJson, "utf8") > 131_072) continue;
    toolCalls.push({
      argumentsJson,
      id: `call-${reqHash}-${toolCalls.length}`,
      name: rawName,
      type: "tool_call",
    });
  }
  return toolCalls;
}

export function takeMatchingStep(
  queue: FounderStateModule.PersistedToolStepV1[],
  label: string,
  round: number,
): FounderStateModule.PersistedToolStepV1 | undefined {
  const index = queue.findIndex(
    (step) => step.label === label && step.round === round,
  );
  if (index >= 0) return queue.splice(index, 1)[0];
  const roundIndex = queue.findIndex((step) => step.round === round);
  if (roundIndex >= 0) return queue.splice(roundIndex, 1)[0];
  return queue.shift();
}

const ORCHESTRATOR_JSON_PRIORITY_KEYS = new Set<string>([
  "edits",
  "steps",
  "readFiles",
  "runCommand",
  "summary",
  "targetFiles",
  "verificationCommands",
  "verifierProtectedPaths",
  "acceptanceCriteria",
]);

function tryParsePlainJsonObject(
  raw: string,
): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  let depth = 0;
  let startIndex = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        startIndex = i;
      }
      depth += 1;
      continue;
    }
    if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && startIndex >= 0) {
        const parsed = tryParsePlainJsonObject(text.slice(startIndex, i + 1));
        if (parsed) {
          results.push(parsed);
        }
        startIndex = -1;
      }
    }
  }
  return results;
}

function pickBestOrchestratorJsonObject(
  candidates: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  if (candidates.length === 0) return undefined;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const obj = candidates[i]!;
    if (
      Object.keys(obj).some((key) => ORCHESTRATOR_JSON_PRIORITY_KEYS.has(key))
    ) {
      return obj;
    }
  }
  return candidates[candidates.length - 1];
}

export function parseOrchestratorJsonObject(
  text: string,
): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const direct = tryParsePlainJsonObject(trimmed);
  if (direct) return direct;

  // Strip local-model thinking tags (<think>...</think>, <thought>...</thought>)
  // before extracting fenced or inline JSON objects.
  const withoutThinking = trimmed
    .replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/giu, "\n")
    .trim();
  const strippedDirect = tryParsePlainJsonObject(withoutThinking);
  if (strippedDirect) return strippedDirect;

  const sources = withoutThinking ? [withoutThinking, trimmed] : [trimmed];
  for (const source of sources) {
    const fenceRe = /```([A-Za-z0-9_-]*)\s*([\s\S]*?)```/gu;
    const jsonFenceCandidates: Record<string, unknown>[] = [];
    const otherFenceCandidates: Record<string, unknown>[] = [];
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(source)) !== null) {
      const lang = (match[1] ?? "").toLowerCase();
      const body = (match[2] ?? "").trim();
      if (!body) continue;
      const parsedBody = tryParsePlainJsonObject(body);
      const objects = parsedBody
        ? [parsedBody]
        : extractBalancedJsonObjects(body);
      if (lang === "json" || lang === "jsonc" || lang === "") {
        jsonFenceCandidates.push(...objects);
      } else {
        otherFenceCandidates.push(...objects);
      }
    }
    const bestFence =
      pickBestOrchestratorJsonObject(jsonFenceCandidates) ??
      pickBestOrchestratorJsonObject(otherFenceCandidates);
    if (bestFence) return bestFence;

    const inlineCandidates = extractBalancedJsonObjects(source);
    const bestInline = pickBestOrchestratorJsonObject(inlineCandidates);
    if (bestInline) return bestInline;
  }

  return undefined;
}

export function isNonEmptyStringArray(
  value: unknown,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
  );
}

export function formatOrchestrationAssistantReply(
  summary: OrchestrationSummaryViewV1,
  result: TaskRuntimeModule.HybridOrchestratorRunResultV1,
): string {
  const lines: string[] = [];
  if (result.merged && summary.mergeCommitSha) {
    lines.push(
      `Orchestration completed and merged cleanly into \`${summary.baseBranch ?? "main"}\` at commit \`${summary.mergeCommitSha.slice(0, 10)}\`.`,
    );
  } else if (summary.status === "awaiting_merge_approval") {
    lines.push(
      `Independent verification passed on branch \`${summary.worktreeBranch ?? "worktree"}\`, and changes are preserved pending merge approval.`,
    );
  } else if (summary.status === "needs_reconciliation") {
    lines.push(
      `Orchestration paused because an external or git side effect requires reconciliation before retrying.`,
    );
  } else if (summary.status === "needs_verification") {
    lines.push(
      `Orchestration finished without passing independent verification, so nothing was merged.`,
    );
  } else if (summary.status === "cancelled") {
    lines.push("Orchestration was cancelled before completion.");
  } else {
    lines.push(
      `Orchestration stopped with status \`${summary.status}\`${result.errorMessage ? `: ${result.errorMessage}` : "."}`,
    );
  }
  if (summary.verificationSummary) {
    lines.push(`Verification: ${summary.verificationSummary}`);
  }
  if (summary.cloudEscalated && summary.escalationReason) {
    lines.push(`Cloud escalation: ${summary.escalationReason}`);
  }
  if (summary.spentUsd > 0) {
    lines.push(
      summary.maxSpendUsd > 0
        ? `Spend: $${summary.spentUsd.toFixed(4)} / $${summary.maxSpendUsd.toFixed(2)}`
        : `Spend: $${summary.spentUsd.toFixed(4)}`,
    );
  }
  return lines.join("\n\n");
}

export function formatGoalCampaignAssistantReply(
  summary: OrchestrationSummaryViewV1,
  state: TaskRuntimeModule.GoalRunStateV1,
): string {
  const completedCount = state.steps.filter(
    (step) => step.status === "completed",
  ).length;
  const totalCount = state.steps.length;
  const lines: string[] = [];

  if (state.status === "awaiting_merge_approval") {
    lines.push(
      `Goal run completed all ${totalCount} verified step(s) on branch \`${state.worktreeBranch || "worktree"}\` and is ready for your merge approval.`,
    );
  } else if (state.status === "paused") {
    lines.push(
      `Goal run paused at step ${completedCount} of ${totalCount}${state.pausedReason ? `: ${state.pausedReason}` : "."}`,
    );
  } else if (state.status === "stalled") {
    lines.push(
      `Goal run paused after repeated failures at step ${completedCount + 1} of ${totalCount}${state.pausedReason ? `: ${state.pausedReason}` : "."}`,
    );
  } else if (state.status === "budget_reached") {
    lines.push(
      `Goal run stopped because the spend cap ($${state.maxSpendUsd.toFixed(2)}) was reached after ${completedCount} of ${totalCount} step(s).`,
    );
  } else if (state.status === "cancelled") {
    lines.push(
      `Goal run stopped after ${completedCount} of ${totalCount} step(s).`,
    );
  } else {
    lines.push(
      `Goal run ended with status \`${state.status}\` after ${completedCount} of ${totalCount} step(s)${state.lastError ? `: ${state.lastError}` : "."}`,
    );
  }

  if (state.steps.length > 0) {
    lines.push(
      state.steps
        .map(
          (step, index) =>
            `${index + 1}. [${step.status}] ${step.title}${step.commitSha ? ` (${step.commitSha.slice(0, 8)})` : ""}`,
        )
        .join("\n"),
    );
  }
  if (summary.spentUsd > 0) {
    lines.push(
      summary.maxSpendUsd > 0
        ? `Spend: $${summary.spentUsd.toFixed(4)} / $${summary.maxSpendUsd.toFixed(2)}`
        : `Spend: $${summary.spentUsd.toFixed(4)}`,
    );
  }
  return lines.join("\n\n");
}

/**
 * Converts a native interactive CLI/ACP permission request (`claude`
 * `control_request`, `codex app-server` `item/commandExecution/requestApproval`
 * / `item/fileChange/requestApproval`, `agy acp` `session/request_permission`)
 * into a resource-scoped `ToolWriteRequestV1` suitable for Teyrin's
 * `ApprovalBrokerV1` without exposing credentials or untrusted raw blobs.
 */
export function buildNativeCliToolWriteRequest(
  request: ModelFabricModule.NativeCliApprovalRequestV1,
  context?: NativeCliApprovalBridgeContextV1,
): ToolWriteRequestV1 {
  const normalizedTool =
    request.toolName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, "_")
      .replace(/^_+|_+$/gu, "")
      .slice(0, 64) || "action";
  const toolName = normalizedTool.startsWith("cli.")
    ? normalizedTool
    : `cli.${request.providerId}.${normalizedTool}`;
  const command =
    typeof request.command === "string" && request.command.trim().length > 0
      ? request.command.trim()
      : undefined;
  const filePaths = (request.filePaths ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .slice(0, 50);
  const kind = command
    ? "cli.command_execution"
    : filePaths.length > 0
      ? "cli.file_change"
      : "cli.tool_permission";
  const providerLabel = isLocalCliProviderId(request.providerId)
    ? localCliDisplayNameFor(request.providerId)
    : request.providerId === "opencode-cli"
      ? "OpenCode CLI"
      : request.providerId;
  const worktreePath =
    typeof context?.worktreePath === "string" &&
    context.worktreePath.trim().length > 0
      ? context.worktreePath.trim()
      : undefined;
  const workspaceId =
    typeof context?.workspaceId === "string" &&
    context.workspaceId.trim().length > 0
      ? context.workspaceId.trim()
      : undefined;
  const projectId =
    typeof context?.projectId === "string" &&
    context.projectId.trim().length > 0
      ? context.projectId.trim()
      : undefined;
  const destination = worktreePath
    ? `${providerLabel} · ${request.protocol} · ${worktreePath}`
    : `${providerLabel} · ${request.protocol}`;
  const question = command
    ? `Allow ${providerLabel} to run this command?`
    : filePaths.length > 0
      ? `Allow ${providerLabel} to modify ${filePaths.length === 1 ? "this file" : `${filePaths.length} files`}?`
      : `Allow ${providerLabel} to run ${request.toolName}?`;
  const summaryText =
    request.summary.trim().slice(0, 1_000) || request.toolName;
  const fields: { readonly label: string; readonly value: string }[] = [
    { label: "Provider", value: providerLabel },
    { label: "Protocol", value: request.protocol },
    { label: "Tool", value: request.toolName },
    { label: "Summary", value: summaryText },
  ];
  if (command) {
    fields.push({ label: "Command", value: command.slice(0, 4_000) });
  }
  if (filePaths.length > 0) {
    fields.push({
      label: "Files",
      value: filePaths.join("\n").slice(0, 4_000),
    });
  }
  if (worktreePath) {
    fields.push({ label: "Workspace", value: worktreePath });
  }
  const payload: JsonObject = {
    protocol: request.protocol,
    providerId: request.providerId,
    requestId: request.requestId,
    summary: summaryText,
    toolName: request.toolName,
    ...(command ? { command } : {}),
    ...(filePaths.length > 0 ? { filePaths } : {}),
    ...(projectId ? { projectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  };
  const scope: ApprovalResourceScopeV1 = {
    operation: kind,
    ...(projectId ? { projectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  };
  return {
    destination,
    fields,
    kind,
    payload,
    question,
    scope,
    toolCallId: `cli_${request.providerId}_${request.requestId}`,
    toolName,
  };
}

/**
 * Routes a native interactive CLI/ACP permission request through Teyrin's
 * scoped approval policy and `ApprovalBrokerV1` / `approveWrite` callback.
 * Enforces deny-wins, verifies execution receipts when issued, always returns
 * single-use (`scope: "once"`) back to the CLI so Teyrin retains policy
 * authority, and fails closed on deny, abort, missing approver, or error.
 */
export async function bridgeNativeCliApprovalRequest(
  request: ModelFabricModule.NativeCliApprovalRequestV1,
  approveWrite: ToolApproverV1 | undefined,
  signal?: AbortSignal,
  context?: NativeCliApprovalBridgeContextV1,
): Promise<ModelFabricModule.NativeCliApprovalDecisionV1> {
  if (signal?.aborted) {
    return { approved: false, reason: "Approval request aborted." };
  }
  const toolRequest = buildNativeCliToolWriteRequest(request, context);
  try {
    if (context?.isApprovalDenied?.(toolRequest)) {
      return { approved: false, reason: "Denied by approval policy." };
    }
    if (context?.evaluateApprovalPolicy) {
      const policy = context.evaluateApprovalPolicy(toolRequest);
      if (policy.denied) {
        return {
          approved: false,
          reason: policy.reason ?? "Denied by approval policy.",
        };
      }
      if (policy.allowed) {
        if (policy.consumeExecution) {
          const consumed = policy.consumeExecution(
            computeApprovalPayloadHash(toolRequest),
          );
          if (!consumed.ok) {
            return {
              approved: false,
              reason:
                consumed.reason ??
                "Approval execution receipt could not be verified.",
            };
          }
        }
        return {
          approved: true,
          ...(policy.reason ? { reason: policy.reason } : {}),
          scope: "once",
        };
      }
    }
    if (!approveWrite) {
      return {
        approved: false,
        reason: "No interactive approval handler is available.",
      };
    }
    const decision = await approveWrite(toolRequest, signal);
    if (signal?.aborted) {
      return { approved: false, reason: "Approval request aborted." };
    }
    if (!decision || decision.approved !== true) {
      return {
        approved: false,
        reason: decision?.reason ?? "Denied by owner.",
      };
    }
    if (decision.consumeExecution) {
      const consumed = decision.consumeExecution(
        computeApprovalPayloadHash(toolRequest),
      );
      if (!consumed.ok) {
        return {
          approved: false,
          reason:
            consumed.reason ??
            "Approval execution receipt could not be verified.",
        };
      }
    }
    return {
      approved: true,
      ...(decision.reason ? { reason: decision.reason } : {}),
      scope: "once",
    };
  } catch {
    return { approved: false, reason: "Approval handler failed." };
  }
}

export function extendedChatRunMetadataKey(runId: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,123}$/.test(runId)) {
    return `ext_${runId}`;
  }
  return `ext_${createHash("sha256").update(runId, "utf8").digest("hex").slice(0, 32)}`;
}

export function normalisePersistedOrchestrationSummary(
  value: unknown,
): OrchestrationSummaryViewV1 | undefined {
  if (!isRecord(value)) return undefined;
  const workPackageId =
    typeof value["workPackageId"] === "string"
      ? value["workPackageId"].trim().slice(0, 128)
      : "";
  const status = value["status"];
  if (
    !workPackageId ||
    typeof status !== "string" ||
    !VALID_ORCHESTRATION_STAGES.has(status as OrchestrationStageViewV1)
  ) {
    return undefined;
  }
  const currentStage =
    typeof value["currentStage"] === "string" &&
    value["currentStage"].trim().length > 0
      ? value["currentStage"].trim().slice(0, 64)
      : status;
  const goal =
    typeof value["goal"] === "string" ? value["goal"].slice(0, 2_000) : "";
  const localAttempts =
    typeof value["localAttempts"] === "number" &&
    Number.isFinite(value["localAttempts"])
      ? Math.max(0, Math.floor(value["localAttempts"]))
      : 0;
  const maxLocalRepairAttempts =
    typeof value["maxLocalRepairAttempts"] === "number" &&
    Number.isFinite(value["maxLocalRepairAttempts"])
      ? Math.max(0, Math.floor(value["maxLocalRepairAttempts"]))
      : 0;
  const spentUsd =
    typeof value["spentUsd"] === "number" && Number.isFinite(value["spentUsd"])
      ? Math.max(0, value["spentUsd"])
      : 0;
  const maxSpendUsd =
    typeof value["maxSpendUsd"] === "number" &&
    Number.isFinite(value["maxSpendUsd"])
      ? Math.max(0, value["maxSpendUsd"])
      : 0;
  const baseBranch =
    typeof value["baseBranch"] === "string" && value["baseBranch"].trim()
      ? value["baseBranch"].trim().slice(0, 128)
      : undefined;
  const worktreeBranch =
    typeof value["worktreeBranch"] === "string" &&
    value["worktreeBranch"].trim()
      ? value["worktreeBranch"].trim().slice(0, 128)
      : undefined;
  const verificationPassed =
    typeof value["verificationPassed"] === "boolean"
      ? value["verificationPassed"]
      : undefined;
  const verificationSummary =
    typeof value["verificationSummary"] === "string" &&
    value["verificationSummary"].trim()
      ? value["verificationSummary"].trim().slice(0, 2_000)
      : undefined;
  const mergeCommitSha =
    typeof value["mergeCommitSha"] === "string" &&
    value["mergeCommitSha"].trim()
      ? value["mergeCommitSha"].trim().slice(0, 64)
      : undefined;
  const escalationReason =
    typeof value["escalationReason"] === "string" &&
    value["escalationReason"].trim()
      ? value["escalationReason"].trim().slice(0, 1_000)
      : undefined;
  const reconciliationPendingCount =
    typeof value["reconciliationPendingCount"] === "number" &&
    Number.isFinite(value["reconciliationPendingCount"]) &&
    value["reconciliationPendingCount"] > 0
      ? Math.floor(value["reconciliationPendingCount"])
      : undefined;
  const prerequisiteMissing =
    value["prerequisiteMissing"] === "git_workspace" ||
    value["prerequisiteMissing"] === "private_chat"
      ? value["prerequisiteMissing"]
      : undefined;
  let checks: OrchestrationSummaryViewV1["checks"];
  if (Array.isArray(value["checks"])) {
    const parsed: {
      readonly name: string;
      readonly passed: boolean;
      readonly summary?: string;
    }[] = [];
    for (const item of value["checks"].slice(0, 32)) {
      if (!isRecord(item)) continue;
      const name =
        typeof item["name"] === "string"
          ? item["name"].trim().slice(0, 256)
          : "";
      if (!name || typeof item["passed"] !== "boolean") continue;
      const summary =
        typeof item["summary"] === "string" && item["summary"].trim()
          ? item["summary"].trim().slice(0, 600)
          : undefined;
      parsed.push({
        name,
        passed: item["passed"],
        ...(summary !== undefined ? { summary } : {}),
      });
    }
    if (parsed.length > 0) checks = parsed;
  }

  const repairAttempts =
    typeof value["repairAttempts"] === "number" &&
    Number.isFinite(value["repairAttempts"])
      ? Math.max(0, Math.floor(value["repairAttempts"]))
      : Math.max(0, localAttempts - 1);
  const runUntilComplete =
    value["runUntilComplete"] === true ? true : undefined;
  const smallCount = (key: string): number | undefined =>
    typeof value[key] === "number" && Number.isFinite(value[key])
      ? Math.min(100, Math.max(0, Math.floor(value[key])))
      : undefined;
  const stepAttempt = smallCount("stepAttempt");
  const maxStepAttempts = smallCount("maxStepAttempts");
  const goalRunId =
    typeof value["goalRunId"] === "string" && value["goalRunId"].trim()
      ? value["goalRunId"].trim().slice(0, 128)
      : undefined;
  let goalSteps: OrchestrationSummaryViewV1["goalSteps"];
  if (Array.isArray(value["goalSteps"])) {
    const parsedSteps: {
      readonly id: string;
      readonly title: string;
      readonly status: string;
    }[] = [];
    for (const item of value["goalSteps"].slice(0, 64)) {
      if (!isRecord(item)) continue;
      const id =
        typeof item["id"] === "string" ? item["id"].trim().slice(0, 128) : "";
      const title =
        typeof item["title"] === "string"
          ? item["title"].trim().slice(0, 256)
          : "";
      const stepStatus =
        typeof item["status"] === "string"
          ? item["status"].trim().slice(0, 32)
          : "";
      if (!id || !title || !stepStatus) continue;
      parsedSteps.push({ id, title, status: stepStatus });
    }
    if (parsedSteps.length > 0) goalSteps = parsedSteps;
  }
  const completedSteps =
    typeof value["completedSteps"] === "number" &&
    Number.isFinite(value["completedSteps"])
      ? Math.max(0, Math.floor(value["completedSteps"]))
      : undefined;
  const totalSteps =
    typeof value["totalSteps"] === "number" &&
    Number.isFinite(value["totalSteps"])
      ? Math.max(0, Math.floor(value["totalSteps"]))
      : undefined;
  const elapsedMs =
    typeof value["elapsedMs"] === "number" &&
    Number.isFinite(value["elapsedMs"])
      ? Math.max(0, Math.floor(value["elapsedMs"]))
      : undefined;
  const canPause =
    typeof value["canPause"] === "boolean" ? value["canPause"] : undefined;
  const canResume =
    typeof value["canResume"] === "boolean" ? value["canResume"] : undefined;
  const pausedReason =
    typeof value["pausedReason"] === "string" && value["pausedReason"].trim()
      ? value["pausedReason"].trim().slice(0, 1_000)
      : undefined;

  let agents: OrchestrationSummaryViewV1["agents"];
  if (Array.isArray(value["agents"])) {
    const validRoles = new Set<OrchestrationAgentActivityViewV1["role"]>([
      "architect",
      "local_worker",
      "local_repair",
      "verifier",
      "cloud_escalation",
      "merge",
      "subagent",
    ]);
    const validStatuses = new Set<OrchestrationAgentActivityViewV1["status"]>([
      "queued",
      "running",
      "completed",
      "paused",
      "failed",
    ]);
    const parsedAgents: OrchestrationAgentActivityViewV1[] = [];
    for (const item of value["agents"].slice(0, 32)) {
      if (!isRecord(item)) continue;
      const id =
        typeof item["id"] === "string" ? item["id"].trim().slice(0, 128) : "";
      const role = item["role"];
      const label =
        typeof item["label"] === "string"
          ? item["label"].trim().slice(0, 128)
          : "";
      const agentStatus = item["status"];
      const currentActivity =
        typeof item["currentActivity"] === "string"
          ? item["currentActivity"].trim().slice(0, 500)
          : "";
      const startedAt =
        typeof item["startedAt"] === "string"
          ? item["startedAt"].trim().slice(0, 64)
          : "";
      if (
        !id ||
        typeof role !== "string" ||
        !validRoles.has(role as OrchestrationAgentActivityViewV1["role"]) ||
        !label ||
        typeof agentStatus !== "string" ||
        !validStatuses.has(
          agentStatus as OrchestrationAgentActivityViewV1["status"],
        ) ||
        !startedAt
      ) {
        continue;
      }
      const providerId =
        typeof item["providerId"] === "string" && item["providerId"].trim()
          ? item["providerId"].trim().slice(0, 64)
          : undefined;
      const modelId =
        typeof item["modelId"] === "string" && item["modelId"].trim()
          ? item["modelId"].trim().slice(0, 128)
          : undefined;
      const stepTitle =
        typeof item["stepTitle"] === "string" && item["stepTitle"].trim()
          ? item["stepTitle"].trim().slice(0, 256)
          : undefined;
      const finishedAt =
        typeof item["finishedAt"] === "string" && item["finishedAt"].trim()
          ? item["finishedAt"].trim().slice(0, 64)
          : undefined;
      const elapsedMs =
        typeof item["elapsedMs"] === "number" &&
        Number.isFinite(item["elapsedMs"]) &&
        item["elapsedMs"] >= 0
          ? Math.floor(item["elapsedMs"])
          : undefined;
      const costUsd =
        typeof item["costUsd"] === "number" &&
        Number.isFinite(item["costUsd"]) &&
        item["costUsd"] >= 0
          ? item["costUsd"]
          : undefined;
      let recentActions: readonly string[] | undefined;
      if (Array.isArray(item["recentActions"])) {
        const cleanedActions = item["recentActions"]
          .filter(
            (entry): entry is string =>
              typeof entry === "string" && entry.trim().length > 0,
          )
          .slice(-20)
          .map((entry) => entry.trim().slice(0, 320));
        if (cleanedActions.length > 0) recentActions = cleanedActions;
      }
      parsedAgents.push({
        id,
        role: role as OrchestrationAgentActivityViewV1["role"],
        label,
        ...(providerId !== undefined ? { providerId } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        status: agentStatus as OrchestrationAgentActivityViewV1["status"],
        currentActivity: currentActivity || label,
        ...(stepTitle !== undefined ? { stepTitle } : {}),
        startedAt,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(recentActions !== undefined ? { recentActions } : {}),
      });
    }
    if (parsedAgents.length > 0) agents = parsedAgents;
  }

  const domain: OrchestrationSummaryViewV1["domain"] =
    value["domain"] === "coding" ||
    value["domain"] === "research" ||
    value["domain"] === "documents" ||
    value["domain"] === "general"
      ? value["domain"]
      : undefined;
  const steeringCount =
    typeof value["steeringCount"] === "number" &&
    Number.isFinite(value["steeringCount"]) &&
    value["steeringCount"] >= 0
      ? Math.floor(value["steeringCount"])
      : undefined;
  const lastSteeringNote =
    typeof value["lastSteeringNote"] === "string" &&
    value["lastSteeringNote"].trim()
      ? value["lastSteeringNote"].trim().slice(0, 240)
      : undefined;
  const reviewerModelLabel =
    typeof value["reviewerModelLabel"] === "string" &&
    value["reviewerModelLabel"].trim()
      ? value["reviewerModelLabel"].trim().slice(0, 160)
      : undefined;
  const walletSummary =
    typeof value["walletSummary"] === "string" && value["walletSummary"].trim()
      ? value["walletSummary"].trim().slice(0, 160)
      : undefined;

  return {
    workPackageId,
    status: status as OrchestrationStageViewV1,
    currentStage,
    goal,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
    localAttempts,
    repairAttempts,
    maxLocalRepairAttempts,
    cloudEscalated: value["cloudEscalated"] === true,
    spentUsd,
    maxSpendUsd,
    ...(verificationPassed !== undefined ? { verificationPassed } : {}),
    ...(verificationSummary !== undefined ? { verificationSummary } : {}),
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
    ...(escalationReason !== undefined ? { escalationReason } : {}),
    ...(reconciliationPendingCount !== undefined
      ? { reconciliationPendingCount }
      : {}),
    ...(prerequisiteMissing !== undefined ? { prerequisiteMissing } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(runUntilComplete !== undefined ? { runUntilComplete } : {}),
    ...(stepAttempt !== undefined ? { stepAttempt } : {}),
    ...(maxStepAttempts !== undefined ? { maxStepAttempts } : {}),
    ...(goalRunId !== undefined ? { goalRunId } : {}),
    ...(goalSteps !== undefined ? { goalSteps } : {}),
    ...(completedSteps !== undefined ? { completedSteps } : {}),
    ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(canPause !== undefined ? { canPause } : {}),
    ...(canResume !== undefined ? { canResume } : {}),
    ...(pausedReason !== undefined ? { pausedReason } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(steeringCount !== undefined ? { steeringCount } : {}),
    ...(lastSteeringNote !== undefined ? { lastSteeringNote } : {}),
    ...(reviewerModelLabel !== undefined ? { reviewerModelLabel } : {}),
    ...(walletSummary !== undefined ? { walletSummary } : {}),
  };
}

function normalisePersistedRouteDecision(
  value: unknown,
): TaskRouteDecisionV1 | undefined {
  if (!isRecord(value)) return undefined;
  if (value["version"] !== TASK_ROUTE_V1_VERSION) return undefined;
  const resolvedMode = value["resolvedMode"];
  const topology = value["topology"];
  const domain = value["domain"];
  const stage = value["stage"];
  const confidence = value["confidence"];
  const decomposabilityScore = value["decomposabilityScore"];
  const readOnlyCeiling = value["readOnlyCeiling"];
  const reason = value["reason"];
  const walletHint = value["walletHint"];
  if (
    (resolvedMode !== "ask" &&
      resolvedMode !== "plan" &&
      resolvedMode !== "build" &&
      resolvedMode !== "orchestrate") ||
    (topology !== "direct" &&
      topology !== "specialist" &&
      topology !== "planned_sequential" &&
      topology !== "parallel_team") ||
    (domain !== "general" &&
      domain !== "coding" &&
      domain !== "research" &&
      domain !== "documents" &&
      domain !== "browser" &&
      domain !== "automation") ||
    (stage !== "user_override" &&
      stage !== "deterministic" &&
      stage !== "local_context" &&
      stage !== "background_classifier") ||
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    typeof decomposabilityScore !== "number" ||
    !Number.isFinite(decomposabilityScore) ||
    typeof readOnlyCeiling !== "boolean" ||
    typeof reason !== "string" ||
    !reason.trim()
  ) {
    return undefined;
  }
  const safeWalletHint: TaskRouteWalletHintV1 | undefined =
    walletHint === "local" ||
    walletHint === "subscription" ||
    walletHint === "api"
      ? walletHint
      : undefined;
  return {
    version: TASK_ROUTE_V1_VERSION,
    resolvedMode: resolvedMode as TaskRouteModeV1,
    topology: topology as TaskRouteTopologyV1,
    domain: domain as TaskRouteDomainV1,
    stage: stage as TaskRouteStageV1,
    confidence: Math.max(0, Math.min(1, confidence)),
    decomposabilityScore: Math.max(0, Math.min(1, decomposabilityScore)),
    readOnlyCeiling,
    reason: reason.trim().slice(0, 600),
    ...(safeWalletHint ? { walletHint: safeWalletHint } : {}),
  };
}

export function normalisePersistedExtendedChatRunMetadata(
  value: unknown,
): PersistedExtendedChatRunMetadataV1 | undefined {
  if (!isRecord(value)) return undefined;
  const chatMode: FounderChatModeV1 | undefined =
    value["chatMode"] === "ask" ||
    value["chatMode"] === "build" ||
    value["chatMode"] === "orchestrate" ||
    value["chatMode"] === "plan"
      ? value["chatMode"]
      : undefined;
  const errorMessage =
    typeof value["errorMessage"] === "string" && value["errorMessage"].trim()
      ? value["errorMessage"].trim().slice(0, 2_000)
      : undefined;
  const orchestration = normalisePersistedOrchestrationSummary(
    value["orchestration"],
  );
  const researchProviderId: PersistedExtendedChatRunMetadataV1["researchProviderId"] =
    value["researchProviderId"] === "auto" ||
    value["researchProviderId"] === "brave" ||
    value["researchProviderId"] === "duckduckgo" ||
    value["researchProviderId"] === "firecrawl" ||
    value["researchProviderId"] === "openrouter" ||
    value["researchProviderId"] === "perplexity" ||
    value["researchProviderId"] === "tavily"
      ? value["researchProviderId"]
      : undefined;
  const routeDecision = normalisePersistedRouteDecision(value["routeDecision"]);
  const verificationStatus:
    ChatRuntimeModule.ChatLoopVerificationStatusV1 | undefined =
    value["verificationStatus"] === "incomplete" ||
    value["verificationStatus"] === "needs_verification"
      ? value["verificationStatus"]
      : undefined;
  const verificationReason =
    typeof value["verificationReason"] === "string" &&
    value["verificationReason"].trim()
      ? value["verificationReason"].trim().slice(0, 2_000)
      : undefined;
  if (
    chatMode === undefined &&
    errorMessage === undefined &&
    orchestration === undefined &&
    researchProviderId === undefined &&
    routeDecision === undefined &&
    verificationStatus === undefined &&
    verificationReason === undefined
  ) {
    return undefined;
  }
  return {
    ...(chatMode !== undefined ? { chatMode } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(orchestration !== undefined ? { orchestration } : {}),
    ...(researchProviderId !== undefined ? { researchProviderId } : {}),
    ...(routeDecision !== undefined ? { routeDecision } : {}),
    ...(verificationReason !== undefined ? { verificationReason } : {}),
    ...(verificationStatus !== undefined ? { verificationStatus } : {}),
  };
}

export function estimatePromptTextTokens(value: string): number {
  return Math.max(1, Math.ceil(value.length / 4) + 4);
}

/**
 * Matches `@teyrin/model-fabric`'s `estimateRequestTokens` so local context
 * trimming fits deterministically inside `maxPromptTokens`.
 */
export function estimateModelRequestTokens(request: ModelRequest): number {
  const messageTokens = request.messages.reduce(
    (total, message) =>
      total +
      message.content.reduce((contentTotal, block) => {
        if (block.type === "text") {
          return contentTotal + estimatePromptTextTokens(block.text);
        }
        if (block.type === "thinking") {
          return contentTotal + estimatePromptTextTokens(block.thinking);
        }
        if (block.type === "image") {
          return contentTotal + 1_600;
        }
        if (block.type === "tool_call") {
          return (
            contentTotal +
            estimatePromptTextTokens(block.name) +
            estimatePromptTextTokens(block.argumentsJson)
          );
        }
        return (
          contentTotal +
          estimatePromptTextTokens(block.name) +
          estimatePromptTextTokens(block.content) +
          (block.images?.length ?? 0) * 1_600
        );
      }, 0),
    0,
  );
  const toolTokens =
    request.tools?.reduce(
      (total, tool) =>
        total +
        estimatePromptTextTokens(tool.name) +
        estimatePromptTextTokens(tool.description) +
        estimatePromptTextTokens(JSON.stringify(tool.inputSchema)),
      0,
    ) ?? 0;
  return messageTokens + toolTokens;
}

export function truncateMiddleWithMarker(
  value: string,
  maxChars: number,
  marker = "\n… [trimmed to fit local context window] …\n",
): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= marker.length + 32) {
    return value.slice(0, Math.max(16, maxChars));
  }
  const available = maxChars - marker.length;
  const headChars = Math.max(16, Math.floor(available * 0.55));
  const tailChars = Math.max(16, available - headChars);
  return `${value.slice(0, headChars)}${marker}${value.slice(value.length - tailChars)}`;
}

export function truncateTailWithMarker(
  value: string,
  maxChars: number,
  marker = "\n… [trimmed to fit local context window]",
): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= marker.length + 16) {
    return value.slice(0, Math.max(16, maxChars));
  }
  return `${value.slice(0, maxChars - marker.length)}${marker}`;
}

export function compactSchemaForLocalContext(
  value: unknown,
  insidePropertiesMap = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => compactSchemaForLocalContext(entry, false));
  }
  if (!isRecord(value)) {
    return value;
  }
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      !insidePropertiesMap &&
      (key === "description" || key === "examples" || key === "title")
    ) {
      continue;
    }
    next[key] = compactSchemaForLocalContext(
      entry,
      !insidePropertiesMap && key === "properties",
    );
  }
  return next;
}

export function compactToolForLocalContext(
  tool: NonNullable<ModelRequest["tools"]>[number],
): NonNullable<ModelRequest["tools"]>[number] {
  const firstSentence = tool.description.split(/(?<=[.!?])\s+/u)[0] ?? "";
  const compactDescription = (
    firstSentence.length > 0 && firstSentence.length <= 120
      ? firstSentence
      : tool.description.slice(0, 120)
  ).trim();
  const compactSchema = compactSchemaForLocalContext(tool.inputSchema);
  return {
    ...tool,
    description: compactDescription || tool.name,
    inputSchema: (isRecord(compactSchema)
      ? compactSchema
      : tool.inputSchema) as typeof tool.inputSchema,
  };
}

/**
 * Trims and compacts a `ModelRequest` cleanly so it fits inside a clamped
 * local `maxPromptTokens` window (such as 8K under `"warn"` or 4K under
 * `"critical"` RAM pressure) without dropping the latest user message or
 * essential system framing.
 */
export function fitModelRequestToPromptTokenLimit(
  request: ModelRequest,
  maxPromptTokens: number,
): ModelRequest {
  if (
    !Number.isFinite(maxPromptTokens) ||
    maxPromptTokens <= 0 ||
    estimateModelRequestTokens(request) <= maxPromptTokens
  ) {
    return request;
  }

  const messages = request.messages.map((message) => ({
    ...message,
    content: message.content.map((block) => ({ ...block })),
  }));
  let tools = request.tools ? [...request.tools] : undefined;

  const build = (): ModelRequest => ({
    ...request,
    messages,
    ...(tools !== undefined ? { tools } : {}),
  });

  const findLatestUserIndex = (): number => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i]!;
      if (candidate.role === "user" && candidate.sourceTrust === "user") {
        return i;
      }
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "user") {
        return i;
      }
    }
    return messages.length - 1;
  };

  const isEssentialTurnContext = (
    message: ModelRequest["messages"][number],
  ): boolean =>
    message.id.startsWith("memory_") ||
    message.id.startsWith("memory_profile_") ||
    message.id.startsWith("owner_global_instructions") ||
    message.id.startsWith("project_owner_instructions") ||
    message.id.startsWith("project_instructions_") ||
    message.id.startsWith("project_rules") ||
    message.id.startsWith("project_decisions") ||
    message.id.startsWith("workspace_review_") ||
    message.id.startsWith("prefetched_") ||
    message.id.startsWith("clarify_venue_");

  // 1. Compact verbose tool descriptions & JSON schema descriptions first
  //    (lossless: preserves all tools, memories, and owner instructions).
  if (tools && tools.length > 0) {
    tools = tools.map((tool) => compactToolForLocalContext(tool));
    if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
      return build();
    }
  }

  // 2. Drop oldest non-system conversational history prior to the latest user
  //    turn, keeping retrieved memories and owner/project instructions intact.
  while (estimateModelRequestTokens(build()) > maxPromptTokens) {
    const latestUserIndex = findLatestUserIndex();
    const dropIndex = messages.findIndex(
      (message, index) =>
        index < latestUserIndex &&
        message.role !== "system" &&
        !isEssentialTurnContext(message),
    );
    if (dropIndex < 0) break;
    messages.splice(dropIndex, 1);
  }
  if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
    return build();
  }

  // 3. Trim oversized tool results (oldest first) while preserving tool call/result pairing.
  for (const capChars of [1_600, 600, 240]) {
    if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
      return build();
    }
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      messages[i] = {
        ...msg,
        content: msg.content.map((block) =>
          block.type === "tool_result" && block.content.length > capChars
            ? {
                ...block,
                content: truncateTailWithMarker(block.content, capChars),
              }
            : block,
        ),
      };
      if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
        return build();
      }
    }
  }

  // 4. Trim trailing lower-priority tools if schemas still crowd a tight 4K/8K
  //    window (preserving referenced tools and keeping memories/instructions).
  if (tools && tools.length > 1) {
    const referencedToolNames = new Set<string>();
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === "tool_call" || block.type === "tool_result") {
          referencedToolNames.add(block.name);
        }
      }
    }
    while (
      tools.length > 1 &&
      estimateModelRequestTokens(build()) > maxPromptTokens
    ) {
      let removeIndex = -1;
      let largestTokens = -1;
      for (let i = tools.length - 1; i >= 1; i -= 1) {
        const candidate = tools[i]!;
        if (!referencedToolNames.has(candidate.name)) {
          const candidateTokens =
            estimatePromptTextTokens(candidate.name) +
            estimatePromptTextTokens(candidate.description) +
            estimatePromptTextTokens(JSON.stringify(candidate.inputSchema));
          if (candidateTokens > largestTokens) {
            largestTokens = candidateTokens;
            removeIndex = i;
          }
        }
      }
      if (removeIndex < 0) break;
      tools.splice(removeIndex, 1);
    }
    if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
      return build();
    }
  }

  // 5. Shorten looked-up web text and the owner's profile, which both put what
  //    matters most first, before leaving anything out. A long web page used to
  //    push out everything Teyrin knows about the owner, then itself.
  const isProfile = (id: string): boolean => id.startsWith("memory_profile_");
  const isWebText = (id: string): boolean => id.startsWith("prefetched_");
  const isOwnerInstruction = (id: string): boolean =>
    id.startsWith("owner_global_instructions") ||
    id.startsWith("project_owner_instructions") ||
    id.startsWith("project_instructions_");
  const shorten = (
    matches: (id: string) => boolean,
    capChars: number,
  ): boolean => {
    const latestUserIndex = findLatestUserIndex();
    for (let i = 0; i < latestUserIndex; i += 1) {
      const msg = messages[i]!;
      if (msg.role === "system" || !matches(msg.id)) continue;
      messages[i] = {
        ...msg,
        content: msg.content.map((block) =>
          block.type === "text" && block.text.length > capChars
            ? { ...block, text: truncateTailWithMarker(block.text, capChars) }
            : block,
        ),
      };
    }
    return estimateModelRequestTokens(build()) <= maxPromptTokens;
  };
  for (const capChars of [6_000, 3_000, 2_000]) {
    if (shorten(isWebText, capChars)) return build();
  }

  // 6. Drop background, least useful first, before shrinking current review
  //    evidence. The profile repeats the facts that matter, so single facts go
  //    first; what the owner told Teyrin to do goes last.
  const dropOrder: readonly ((id: string) => boolean)[] = [
    (id) => id.startsWith("memory_") && !isProfile(id),
    (id) => !isProfile(id) && !isWebText(id) && !isOwnerInstruction(id),
    isWebText,
    isProfile,
    () => true,
  ];
  for (const droppable of dropOrder) {
    if (droppable === isWebText && shorten(isProfile, 1_500)) return build();
    while (estimateModelRequestTokens(build()) > maxPromptTokens) {
      const latestUserIndex = findLatestUserIndex();
      const dropIndex = messages.findLastIndex(
        (message, index) =>
          index < latestUserIndex &&
          message.role !== "system" &&
          !message.id.startsWith("workspace_review_") &&
          droppable(message.id),
      );
      if (dropIndex < 0) break;
      messages.splice(dropIndex, 1);
    }
  }
  if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
    return build();
  }

  // 7. Compact verbose system framing while preserving core system instructions.
  for (const capChars of [2_400, 1_200, 600]) {
    if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
      return build();
    }
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role !== "system") continue;
      messages[i] = {
        ...msg,
        content: msg.content.map((block) =>
          block.type === "text" && block.text.length > capChars
            ? { ...block, text: truncateTailWithMarker(block.text, capChars) }
            : block,
        ),
      };
      if (estimateModelRequestTokens(build()) <= maxPromptTokens) {
        return build();
      }
    }
  }

  // 8. Last resort: trim the middle of oversized user/assistant text blocks so
  //    essential prefix + latest request always fit inside maxPromptTokens.
  const current = build();
  const currentTokens = estimateModelRequestTokens(current);
  if (currentTokens > maxPromptTokens) {
    const overageChars = Math.max(
      128,
      (currentTokens - maxPromptTokens + 32) * 4,
    );
    let remainingToTrim = overageChars;
    for (let i = 0; i < messages.length && remainingToTrim > 0; i += 1) {
      const msg = messages[i]!;
      messages[i] = {
        ...msg,
        content: msg.content.map((block) => {
          if (remainingToTrim <= 0 || block.type !== "text") return block;
          if (block.text.length <= 240) return block;
          const trimAmount = Math.min(remainingToTrim, block.text.length - 200);
          remainingToTrim -= trimAmount;
          return {
            ...block,
            text: truncateMiddleWithMarker(
              block.text,
              block.text.length - trimAmount,
            ),
          };
        }),
      };
    }
  }

  return build();
}

export function fitCompatPromptTextToTokenLimit(
  prompt: string,
  maxPromptTokens: number,
): string {
  if (
    !Number.isFinite(maxPromptTokens) ||
    maxPromptTokens <= 0 ||
    estimatePromptTextTokens(prompt) <= maxPromptTokens
  ) {
    return prompt;
  }
  const maxChars = Math.max(256, (maxPromptTokens - 8) * 4);
  return truncateMiddleWithMarker(prompt, maxChars);
}

/**
 * Classifies a chat turn using both the current prompt and recent conversation
 * turns so follow-up document, file-writing, connector, and coding requests
 * never fall into the compact `"quick"` tier.
 */
export function classifyTurnTaskKind(input: {
  readonly codingSessionActive: boolean;
  readonly hasActiveCodeWorkspace: boolean;
  readonly previousTurnSummary?: string;
  readonly prompt: string;
  readonly recentMessages?: readonly ToolProfileRecentMessageV1[];
  readonly requirements: Pick<ModelRequirements, "minContextTokens" | "vision">;
}): TaskKindV1 {
  const turnIntent = analyzeConversationTurnIntent({
    codingSessionActive: input.codingSessionActive,
    ...(input.previousTurnSummary !== undefined
      ? { previousTurnSummary: input.previousTurnSummary }
      : {}),
    prompt: input.prompt,
    ...(input.recentMessages !== undefined
      ? { recentMessages: input.recentMessages }
      : {}),
  });
  const baseKind = input.codingSessionActive
    ? "coding"
    : classifyTask(input.prompt, input.requirements, {
        hasActiveCodeWorkspace: input.hasActiveCodeWorkspace,
      });

  if (input.requirements.vision === true) return "vision";
  // Screen and UI reviews need a model that can see the screenshots.
  if (wantsVisualReview(input.prompt)) return "vision";
  if ((input.requirements.minContextTokens ?? 0) > 60_000)
    return "long_context";
  // Inside an active coding workspace, coding work takes precedence over
  // document/save phrasing (e.g. "Data-Loss Report" or "user save") so Auto
  // stays on reliable coding workhorses rather than slow reasoning models.
  if (
    input.codingSessionActive ||
    (input.hasActiveCodeWorkspace &&
      (turnIntent.hasCodingIntent || baseKind === "coding"))
  ) {
    return "coding";
  }
  if (turnIntent.hasDocumentIntent || turnIntent.hasFileWriteIntent) {
    return "reasoning";
  }
  if (
    !input.codingSessionActive &&
    baseKind === "reasoning" &&
    isWebsiteReviewRequest(input.prompt)
  ) {
    return "reasoning";
  }
  if (turnIntent.hasCodingIntent) {
    return "coding";
  }
  if (
    turnIntent.hasConnectorIntent ||
    conversationWantsComputerControl(input.prompt, input.recentMessages)
  ) {
    // Connector actions and using apps on this computer need a model that
    // calls tools reliably, not the smallest fast one.
    return baseKind === "quick" ? "general" : baseKind;
  }
  // Whoever asks for a translation usually cannot check it, and the smallest
  // models invent words in the less common languages.
  if (
    baseKind === "quick" &&
    /\btranslat(?:e|ion|ing)\b/iu.test(input.prompt)
  ) {
    return "general";
  }
  // Picking things to buy means opening several shop pages and comparing them,
  // which the smallest models skip.
  if (baseKind === "quick" && wantsProductPicksV1(input.prompt)) {
    return "general";
  }
  return baseKind;
}

/** True when Auto treats this turn as heavy work rather than everyday chat. */
export function isHeavyAutoLane(
  taskKind: TaskKindV1,
  heavyWorkflow: boolean,
): boolean {
  return (
    heavyWorkflow ||
    taskKind === "coding" ||
    taskKind === "reasoning" ||
    taskKind === "long_context" ||
    taskKind === "vision"
  );
}

/**
 * Within one reply, after a provider has failed, tries other cloud providers
 * before more models from the cloud provider that failed (a CLI or API outage
 * usually affects all of its models), while NEVER promoting local Ollama
 * models ahead of remaining cloud siblings after a single-model cloud blip.
 * Order within each bucket is otherwise unchanged.
 */
export function demoteFailedProviders<
  T extends {
    readonly isLocal?: boolean;
    readonly providerId: string;
  },
>(
  candidates: readonly T[],
  failed: readonly { readonly providerId: string }[],
): readonly T[] {
  if (failed.length === 0) return candidates;
  const failedProviders = new Set(failed.map((entry) => entry.providerId));
  const isLocal = (candidate: T): boolean =>
    candidate.isLocal === true || candidate.providerId === "ollama";
  const freshCloud: T[] = [];
  const failedProviderCloud: T[] = [];
  const freshLocal: T[] = [];
  const failedProviderLocal: T[] = [];
  for (const candidate of candidates) {
    const local = isLocal(candidate);
    const failedProvider = failedProviders.has(candidate.providerId);
    if (local) {
      if (failedProvider) {
        failedProviderLocal.push(candidate);
      } else {
        freshLocal.push(candidate);
      }
    } else if (failedProvider) {
      failedProviderCloud.push(candidate);
    } else {
      freshCloud.push(candidate);
    }
  }
  if (freshCloud.length === 0 && freshLocal.length === 0) return candidates;
  return [
    ...freshCloud,
    ...failedProviderCloud,
    ...freshLocal,
    ...failedProviderLocal,
  ];
}

/**
 * Keeps one model per conversation: moves the model that answered the
 * previous turn to the front when it is still available, not cooling down,
 * and the turn stays in the same lane. Owner pins are applied by the caller
 * and win over this.
 */
export function preferConversationRoute<
  T extends { readonly providerId: string; readonly model: string },
>(
  candidates: readonly T[],
  remembered:
    | {
        readonly providerId: string;
        readonly model: string;
        readonly heavyLane: boolean;
      }
    | undefined,
  heavyLane: boolean,
  cooldownKeys?: ReadonlySet<string>,
): readonly T[] {
  if (!remembered || remembered.heavyLane !== heavyLane) return candidates;
  const match = candidates.find(
    (candidate) =>
      candidate.providerId === remembered.providerId &&
      candidate.model === remembered.model,
  );
  if (!match || isCandidateCooledDown(match, cooldownKeys)) return candidates;
  // Never keep a conversation stuck on an OpenRouter `:free` or proxy fallback
  // in the heavy lane once a healthy direct cloud/subscription route leads.
  if (
    heavyLane &&
    candidates[0] &&
    (isFreeAggregatorVariant(match) || isAggregatorOrProxyRoute(match)) &&
    !isFreeAggregatorVariant(candidates[0]) &&
    !isAggregatorOrProxyRoute(candidates[0])
  ) {
    return candidates;
  }
  return [match, ...candidates.filter((candidate) => candidate !== match)];
}

/**
 * Expected reply time for everyday chat when a CLI has no measured history.
 * Claude Code streams words as they are written; Codex and Antigravity return
 * the whole answer at the end, so a short reply still takes 20-60 s.
 */
const CLI_CHAT_LATENCY_PRIOR_MS: Readonly<Record<string, number>> = {
  "claude-cli": 8_000,
};
const DEFAULT_CLI_CHAT_LATENCY_PRIOR_MS = 30_000;

/**
 * Orders subscription CLIs for everyday chat by how quickly they answer:
 * measured average latency when available, otherwise a per-CLI prior.
 * The sort is stable, so equal estimates keep their quality order.
 */
export function sortClisByChatResponsiveness<
  T extends { readonly providerId: string; readonly model: string },
>(clis: readonly T[], latencyMsByRoute?: ReadonlyMap<string, number>): T[] {
  const estimate = (candidate: T): number => {
    const measured = latencyMsByRoute?.get(
      `${candidate.providerId}::${candidate.model}`,
    );
    if (
      typeof measured === "number" &&
      Number.isFinite(measured) &&
      measured > 0
    )
      return measured;
    return (
      CLI_CHAT_LATENCY_PRIOR_MS[candidate.providerId] ??
      DEFAULT_CLI_CHAT_LATENCY_PRIOR_MS
    );
  };
  const sorted = clis
    .map((candidate, index) => ({ candidate, index, ms: estimate(candidate) }))
    .sort((left, right) => left.ms - right.ms || left.index - right.index)
    .map(({ candidate }) => candidate);
  // Take one model per provider in turn, so a failing CLI fails over to a
  // different CLI instead of to another model of the same one.
  const byProvider = new Map<string, T[]>();
  for (const candidate of sorted) {
    const list = byProvider.get(candidate.providerId) ?? [];
    list.push(candidate);
    byProvider.set(candidate.providerId, list);
  }
  const interleaved: T[] = [];
  const queues = [...byProvider.values()];
  for (let round = 0; interleaved.length < sorted.length; round++) {
    for (const queue of queues) {
      const candidate = queue[round];
      if (candidate) interleaved.push(candidate);
    }
  }
  return interleaved;
}

/**
 * Highest combined input + output price (USD per million tokens) at which a
 * metered API still leads the light lane ahead of free subscription CLIs.
 */
export const LIGHT_LANE_MAX_PRICE_PER_MILLION = 5;

function isLightLaneAffordable(candidate: AvailableModelV1): boolean {
  const prompt = candidate.promptPerMillionTokens;
  const completion = candidate.completionPerMillionTokens;
  if (
    typeof prompt !== "number" ||
    typeof completion !== "number" ||
    !Number.isFinite(prompt) ||
    !Number.isFinite(completion) ||
    prompt < 0 ||
    completion < 0
  ) {
    return false;
  }
  return prompt + completion <= LIGHT_LANE_MAX_PRICE_PER_MILLION;
}

/**
 * Two-Lane Auto Routing for Balanced mode:
 * - Lane 1 (everyday chat & quick web research): a warm persistent
 *   subscription session first, then the Teyrin plan, then cheap fast
 *   streaming APIs, ahead of
 *   spawning slow one-shot subscription CLI subprocesses. Metered APIs above
 *   `LIGHT_LANE_MAX_PRICE_PER_MILLION` or with unknown price come after the
 *   free CLIs, then local models.
 * - Lane 2 (heavy coding, document generation, multi-tool agent workflows):
 *   reserves subscription CLIs (preferring persistent `NativeCliSessionPoolV1`
 *   sessions when enabled/active) and flagship models.
 */
export function applyTwoLaneAutoRouting(
  candidates: readonly AvailableModelV1[],
  context: {
    readonly activeNativeCliProviders?: ReadonlySet<string>;
    readonly championRoute?: {
      readonly model: string;
      readonly providerId: string;
    };
    readonly cooldownKeys?: ReadonlySet<string>;
    readonly evidenceByRoute?: ReadonlyMap<
      string,
      { readonly reliabilityPct: number; readonly samples: number }
    >;
    readonly heavyWorkflow: boolean;
    /** Measured average reply time per `providerId::model`, when known. */
    readonly latencyMsByRoute?: ReadonlyMap<string, number>;
    readonly localOnly?: boolean;
    readonly mode: AutoRoutingModeV1;
    readonly persistentCapableCliProviders?: ReadonlySet<string>;
    readonly pinned?: { readonly model: string; readonly providerId: string };
    readonly taskKind: TaskKindV1;
    readonly zeroRetentionProviderIds?: ReadonlySet<string>;
  },
): readonly AvailableModelV1[] {
  if (context.mode !== "balanced" || candidates.length <= 1) {
    return candidates;
  }

  const pinnedFirst =
    context.pinned &&
    candidates[0] &&
    candidates[0].providerId === context.pinned.providerId &&
    candidates[0].model === context.pinned.model &&
    !isCandidateCooledDown(candidates[0], context.cooldownKeys)
      ? candidates[0]
      : undefined;
  const rest = pinnedFirst ? candidates.slice(1) : [...candidates];

  const healthy: AvailableModelV1[] = [];
  const cooledDown: AvailableModelV1[] = [];
  for (const candidate of rest) {
    if (isCandidateCooledDown(candidate, context.cooldownKeys)) {
      cooledDown.push(candidate);
    } else {
      healthy.push(candidate);
    }
  }

  const isHeavyLane =
    context.heavyWorkflow ||
    context.taskKind === "coding" ||
    context.taskKind === "reasoning" ||
    context.taskKind === "long_context" ||
    context.taskKind === "vision";

  if (!isHeavyLane) {
    // The plan answers as quickly as any API and is already paid for.
    const planApi: AvailableModelV1[] = [];
    const trustedStreamingApi: AvailableModelV1[] = [];
    const lowerTrustStreamingApi: AvailableModelV1[] = [];
    // Metered APIs that cost more than a light-lane reply is worth, or whose
    // price is unknown (F01), never jump ahead of free subscriptions.
    const costlyStreamingApi: AvailableModelV1[] = [];
    const activePersistentClis: AvailableModelV1[] = [];
    const otherClis: AvailableModelV1[] = [];
    const localModels: AvailableModelV1[] = [];
    for (const candidate of healthy) {
      if (isPlanEverydayModel(candidate)) {
        planApi.push(candidate);
      } else if (candidate.isSubscription === true) {
        if (context.activeNativeCliProviders?.has(candidate.providerId)) {
          activePersistentClis.push(candidate);
        } else {
          otherClis.push(candidate);
        }
      } else if (
        candidate.isLocal === true ||
        candidate.providerId === "ollama"
      ) {
        localModels.push(candidate);
      } else if (!isLightLaneAffordable(candidate)) {
        costlyStreamingApi.push(candidate);
      } else if (
        isLowerTrustCloudModelOrProvider(
          candidate.providerId,
          candidate.model,
          {
            isLocal: false,
            zeroRetention:
              context.zeroRetentionProviderIds?.has(candidate.providerId) ===
              true,
          },
        )
      ) {
        lowerTrustStreamingApi.push(candidate);
      } else {
        trustedStreamingApi.push(candidate);
      }
    }
    // A warm persistent subscription session answers quickly at $0, so it
    // leads; cold one-shot CLIs still yield to cheap streaming APIs.
    const reordered = [
      ...sortClisByChatResponsiveness(
        activePersistentClis,
        context.latencyMsByRoute,
      ),
      ...planApi,
      ...trustedStreamingApi,
      ...lowerTrustStreamingApi,
      ...sortClisByChatResponsiveness(otherClis, context.latencyMsByRoute),
      ...costlyStreamingApi,
      ...localModels,
      ...cooledDown,
    ];
    return pinnedFirst ? [pinnedFirst, ...reordered] : reordered;
  }

  // Heavy lane: keep small local models (<= 14B) out of cloud-enabled coding
  // failover completely whenever any non-hard-benched cloud model exists
  // (healthy or in brief model-level transient cooldown), and behind cloud
  // models for other heavy tasks; preserve persistent-session-capable CLI
  // priority within the subscription CLI group.
  const healthyPrimary: AvailableModelV1[] = [];
  const healthySmallLocal: AvailableModelV1[] = [];
  for (const candidate of healthy) {
    if (isSmallLocalModel(candidate)) {
      healthySmallLocal.push(candidate);
    } else {
      healthyPrimary.push(candidate);
    }
  }
  // Keep briefly cooled-down cloud siblings (model-level transient cooldown,
  // NOT provider-wide 401/402/403 hard benches) ahead of <=14B local models so
  // coding failover never detours onto qwen3:8b when another cloud sibling is
  // merely resting after a momentary blip.
  const transientModelCooledCloud: AvailableModelV1[] = [];
  const otherCooledDown: AvailableModelV1[] = [];
  for (const candidate of cooledDown) {
    const isLocal =
      candidate.isLocal === true || candidate.providerId === "ollama";
    const providerWideBlocked =
      context.cooldownKeys?.has(candidate.providerId) === true;
    if (!isLocal && !providerWideBlocked) {
      transientModelCooledCloud.push(candidate);
    } else {
      otherCooledDown.push(candidate);
    }
  }
  const hasNonHardBenchedCloud =
    context.localOnly !== true &&
    (healthyPrimary.some(
      (candidate) =>
        candidate.isLocal !== true && candidate.providerId !== "ollama",
    ) ||
      transientModelCooledCloud.length > 0);
  const omitSmallLocal =
    (context.taskKind === "coding" || context.heavyWorkflow) &&
    context.localOnly !== true &&
    hasNonHardBenchedCloud;

  const primaryOrdered =
    context.persistentCapableCliProviders &&
    context.persistentCapableCliProviders.size > 0
      ? (() => {
          const persistent = context.persistentCapableCliProviders;
          const active = context.activeNativeCliProviders;
          return [...healthyPrimary].sort((left, right) => {
            const leftIsCli = left.isSubscription === true;
            const rightIsCli = right.isSubscription === true;
            if (leftIsCli && rightIsCli) {
              const leftTier = left.tier ?? inferModelTier(left);
              const rightTier = right.tier ?? inferModelTier(right);
              if (leftTier === rightTier) {
                const leftRank = active?.has(left.providerId)
                  ? 2
                  : persistent.has(left.providerId)
                    ? 1
                    : 0;
                const rightRank = active?.has(right.providerId)
                  ? 2
                  : persistent.has(right.providerId)
                    ? 1
                    : 0;
                if (rightRank !== leftRank) {
                  return rightRank - leftRank;
                }
              }
            }
            return 0;
          });
        })()
      : healthyPrimary;

  // In Balanced coding mode, keep healthy primary coding models (including
  // $0 subscription CLIs, direct strong coders, active champions, and
  // direct cloud models with sufficient verified evidence) ahead of
  // OpenRouter/aggregator proxy routes and `:free` variants, keeping proxy and
  // `:free` routes as clean fallbacks whenever primary direct providers are
  // unavailable.
  const isHeavyPrimaryCodingCandidate = (
    candidate: AvailableModelV1,
  ): boolean => {
    if (candidate.isSubscription === true) return true;
    if (isDirectStrongCloudCodingModel(candidate)) return true;
    if (
      context.championRoute &&
      context.championRoute.providerId === candidate.providerId &&
      context.championRoute.model === candidate.model &&
      !isFreeAggregatorVariant(candidate)
    ) {
      return true;
    }
    if (
      candidate.isLocal !== true &&
      candidate.providerId !== "ollama" &&
      !isAggregatorOrProxyRoute(candidate) &&
      !isFreeAggregatorVariant(candidate)
    ) {
      const ev = context.evidenceByRoute?.get(
        `${candidate.providerId}::${candidate.model}`,
      );
      if (ev && ev.samples >= 6 && ev.reliabilityPct >= 75) {
        return true;
      }
    }
    return false;
  };
  const hasPrimaryCoder =
    context.taskKind === "coding" &&
    context.localOnly !== true &&
    primaryOrdered.some(isHeavyPrimaryCodingCandidate);
  const orderedPrimary = hasPrimaryCoder
    ? [
        ...primaryOrdered.filter(isHeavyPrimaryCodingCandidate),
        ...primaryOrdered.filter(
          (candidate) =>
            !isHeavyPrimaryCodingCandidate(candidate) &&
            isAggregatorOrProxyRoute(candidate) &&
            !isFreeAggregatorVariant(candidate),
        ),
        ...primaryOrdered.filter(
          (candidate) =>
            !isHeavyPrimaryCodingCandidate(candidate) &&
            !isAggregatorOrProxyRoute(candidate) &&
            !isFreeAggregatorVariant(candidate),
        ),
        ...primaryOrdered.filter(
          (candidate) =>
            !isHeavyPrimaryCodingCandidate(candidate) &&
            isFreeAggregatorVariant(candidate),
        ),
      ]
    : primaryOrdered;

  const reordered = [
    ...orderedPrimary,
    ...transientModelCooledCloud,
    ...(omitSmallLocal ? [] : healthySmallLocal),
    ...otherCooledDown,
  ];
  return pinnedFirst ? [pinnedFirst, ...reordered] : reordered;
}

const QUOTA_OR_CREDIT_LIMIT_RE =
  /\b(?:status 402|402|429|quota|rate.?limit|weekly limit|daily limit|hit (?:your|its) limit|limit reached|credits or payment limit|usage.?limit|out of (?:usage )?credits)\b/iu;

export function isQuotaOrCreditLimitMessage(message: string): boolean {
  return QUOTA_OR_CREDIT_LIMIT_RE.test(message);
}
