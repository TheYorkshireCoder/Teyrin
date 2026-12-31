import {
  MODEL_THINKING_SIGNATURE_MAX_LENGTH,
  MODEL_TOOL_PROTOCOL_LIMITS,
  assertModelEvent,
  assertModelExecutionPolicyV2,
  assertModelProviderEventV2,
  assertModelRequest,
  assertModelToolCallContentBlock,
  type CanonicalMessage,
  type ImageContentBlock,
  type ModelAssistantContentBlock,
  type ModelEvent,
  type ModelExecutionPolicyV2,
  type ModelFinishReason,
  type ModelRequest,
  type ModelToolCallContentBlock,
  type ModelToolDefinition,
  type ModelUsage,
  type TextContentBlock,
  type ThinkingContentBlock,
} from "@teyrin/contracts";

import {
  awaitProviderAbort,
  canonicalToolCallId,
  completionFloor,
  createWireToolNameCodec,
  effectiveInvocationLimits,
  ensureEndpoint,
  estimateRequestTokens,
  estimateTextTokens,
  normaliseToolArgumentsForLoop,
  readSseEvents,
  toolCallCompletedEvent,
  toolUsageFloor,
  validateBoundedPolicyRequest,
  type BoundedProviderAdapterOptions,
  type FetchImplementation,
  type ProviderAdapter,
  type ProviderCredentials,
  type ProviderInvocationOptionsV1,
  type ProviderRoute,
  type WireToolNameCodec,
} from "./adapter-shared.js";
import {
  DEFAULT_OLLAMA_THINKING_STALL_TIMEOUT_MS,
  OllamaThinkingStallError,
  createOllamaChatFetch,
  createThinkingStallGuard,
  isOllamaQwen3ThinkingModel,
  resolveRequestThinkingStallTimeoutMs,
  resolveThinkingStallTimeoutMs,
} from "./ollama-native-chat.js";
import { createDirectAnthropicAdapter } from "./anthropic.js";
import { createDirectGeminiAdapter } from "./gemini.js";
import {
  createProviderHttpError,
  summariseProviderStreamError,
} from "./redaction.js";
import { attachProviderReportedCostUsd } from "./usage-ledger.js";

export {
  DEFAULT_OLLAMA_THINKING_STALL_TIMEOUT_MS,
  estimateRequestTokens,
  estimateTextTokens,
  type BoundedProviderAdapterOptions,
  type FetchImplementation,
  type ProviderAdapter,
  type ProviderCredentials,
  type ProviderInvocationOptionsV1,
  type ProviderRoute,
};

const DIRECT_DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT =
  "https://api.deepseek.com/chat/completions";
const DIRECT_ANTHROPIC_MESSAGES_ENDPOINT =
  "https://api.anthropic.com/v1/messages";
const GEMINI_ENDPOINT_ORIGIN = "https://generativelanguage.googleapis.com";
const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;

interface OpenAiToolCallDelta {
  readonly function?: {
    readonly arguments?: Record<string, unknown> | string | null;
    readonly name?: string | null;
  } | null;
  readonly id?: string | null;
  readonly index?: number | null;
  readonly type?: string | null;
}

interface OpenAiChoice {
  readonly delta?: {
    readonly content?: string | null;
    readonly reasoning?: string | null;
    readonly reasoning_content?: string | null;
    readonly reasoning_details?:
      Record<string, unknown> | readonly unknown[] | null;
    readonly tool_calls?: readonly OpenAiToolCallDelta[] | null;
  } | null;
  readonly finish_reason?: string | null;
  readonly index?: number | null;
}

interface OpenAiChunk {
  readonly choices?: readonly OpenAiChoice[] | null;
  readonly error?: unknown;
  readonly usage?: {
    readonly cache_creation_input_tokens?: number | null;
    readonly cache_read_input_tokens?: number | null;
    readonly completion_tokens?: number | null;
    readonly cost?: number | null;
    readonly prompt_cache_hit_tokens?: number | null;
    readonly prompt_cache_miss_tokens?: number | null;
    readonly prompt_tokens?: number | null;
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number | null;
    } | null;
    readonly total_tokens?: number | null;
  } | null;
}

export const DEFAULT_CLOUD_STREAM_IDLE_TIMEOUT_MS = 75_000;

export interface OpenAiCompatibleBoundedAdapterOptions extends BoundedProviderAdapterOptions {
  /**
   * Optional per-chunk idle timeout for cloud SSE streams in milliseconds.
   * Defaults to 75,000 ms and is always bounded by `effectiveLimits.timeoutMs`.
   */
  readonly cloudIdleTimeoutMs?: number;
  /** Optional extra HTTP headers (never allowed to override Authorization or Content-Type). */
  readonly extraHeaders?: () => Readonly<Record<string, string>> | undefined;
  /** For a local Ollama: how many tokens a model should hold for a chat. */
  readonly ollamaContextTokensFor?: (model: string) => number;
  /**
   * Optional thinking-only stall timeout in milliseconds for local Ollama
   * Qwen 3 / Qwen 3.5 models. Defaults to 20,000 ms; when exceeded with zero
   * answer content and zero tool calls on a quick/default turn, the stream
   * aborts and retries once with thinking disabled (`reasoning_effort: "none"`
   * / `think: false`). Pass `0` to disable; high-effort (`"high"`) turns and
   * per-request `thinkingStallTimeoutMs: 0` invocations do not arm the abort.
   */
  readonly thinkingStallTimeoutMs?: number;
}

const GENERIC_LIMITS: ModelExecutionPolicyV2["limits"] = {
  maxBytes: 50_000_000,
  maxChunks: 100_000,
  maxCompletionTokens: 1_000_000,
  maxEventBytes: 5_000_000,
  maxLineBytes: 1_000_000,
  maxPromptTokens: 1_000_000,
  timeoutMs: 300_000,
};
const MAX_PROVIDER_TOOL_CALL_ID_BYTES = 256;
/**
 * Provider-native server-executed tool envelopes must never silently pass
 * through the canonical stream; benign vendor metadata fields are tolerated.
 */
const FORBIDDEN_OPENAI_DELTA_FIELDS = new Set([
  "code_interpreter_calls",
  "mcp_calls",
  "server_tool_calls",
  "server_tool_use",
  "web_search_calls",
]);

function isProviderToolCallId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_PROVIDER_TOOL_CALL_ID_BYTES
  );
}

const DEEPSEEK_CHAT_MAX_TOKENS = 8_192;

function usesMaxCompletionTokens(model: string): boolean {
  const trimmed = model.trim().toLowerCase();
  const bare = trimmed.includes("/")
    ? trimmed.slice(trimmed.lastIndexOf("/") + 1)
    : trimmed;
  return /^(?:o[1-9](?:$|[.-])|gpt-5|gpt-6)/iu.test(bare);
}

function isDeepSeekChatRoute(
  endpoint: URL,
  routeId: string,
  model: string,
): boolean {
  const isDeepSeek =
    endpoint.hostname === "api.deepseek.com" || routeId === "deepseek";
  return isDeepSeek && model.trim().toLowerCase() === "deepseek-chat";
}

function outboundCompletionTokenLimit(
  endpoint: URL,
  routeId: string,
  model: string,
  requestedMaxTokens: number,
): number {
  if (isDeepSeekChatRoute(endpoint, routeId, model)) {
    return Math.min(requestedMaxTokens, DEEPSEEK_CHAT_MAX_TOKENS);
  }
  return requestedMaxTokens;
}

function isOllamaOpenAiCompatibleRoute(
  endpoint: URL,
  routeId: string,
): boolean {
  const lowerId = routeId.trim().toLowerCase();
  if (
    lowerId === "ollama" ||
    lowerId.startsWith("ollama-") ||
    lowerId.startsWith("ollama:")
  ) {
    return true;
  }
  const lowerHost = endpoint.hostname.toLowerCase();
  const isLoopback =
    endpoint.protocol === "http:" &&
    (lowerHost === "127.0.0.1" ||
      lowerHost === "localhost" ||
      lowerHost === "::1" ||
      lowerHost === "[::1]");
  return isLoopback && endpoint.port === "11434";
}

/** These use `prompt_cache_key` to send a chat where its start is cached. */
function takesPromptCacheKey(endpoint: URL, routeId: string): boolean {
  return (
    routeId === "openai" ||
    routeId === "openrouter" ||
    routeId === "teyrin" ||
    routeId.startsWith("openrouter-") ||
    endpoint.hostname === "api.openai.com" ||
    endpoint.hostname === "openrouter.ai"
  );
}

function isOpenRouterOrAnthropicModel(
  endpoint: URL,
  routeId: string,
  model: string,
): boolean {
  const lowerModel = model.toLowerCase();
  return (
    routeId === "openrouter" ||
    routeId.startsWith("openrouter-") ||
    endpoint.hostname === "openrouter.ai" ||
    lowerModel.includes("claude") ||
    lowerModel.includes("anthropic")
  );
}

function asProviderContent(
  blocks: readonly (ImageContentBlock | TextContentBlock)[],
): Record<string, unknown>[] {
  return blocks.map((block) => {
    if (block.type === "text") return { text: block.text, type: "text" };
    return { image_url: { url: block.url }, type: "image_url" };
  });
}

function asProviderMessageContent(
  blocks: readonly (ImageContentBlock | TextContentBlock)[],
): string | Record<string, unknown>[] {
  if (blocks.every((block) => block.type === "text")) {
    return blocks.map((block) => block.text).join("\n");
  }
  return asProviderContent(blocks);
}

function providerToolCall(
  block: ModelToolCallContentBlock,
  codec: WireToolNameCodec,
): Record<string, unknown> {
  return {
    function: {
      arguments: block.argumentsJson,
      name: codec.encode(block.name),
    },
    id: block.id,
    type: "function",
  };
}

function providerMessages(
  canonicalMessages: readonly CanonicalMessage[],
  codec: WireToolNameCodec,
  options?: { readonly requireDeepSeekReasoningContent?: boolean },
): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  const pendingToolImages: Record<string, unknown>[] = [];
  const flushPendingToolImages = (): void => {
    if (pendingToolImages.length === 0) return;
    messages.push(...pendingToolImages);
    pendingToolImages.length = 0;
  };

  for (const message of canonicalMessages) {
    if (message.role !== "tool") {
      flushPendingToolImages();
    }
    if (message.role === "assistant") {
      const text = message.content.filter(
        (block): block is TextContentBlock => block.type === "text",
      );
      const thinking = message.content.filter(
        (block): block is ThinkingContentBlock =>
          block.type === "thinking" && block.redacted !== true,
      );
      const calls = message.content.filter(
        (block): block is ModelToolCallContentBlock =>
          block.type === "tool_call",
      );
      const reasoningText = thinking
        .map((block) => block.thinking)
        .filter((value) => value.length > 0)
        .join("\n");
      const includeReasoningContent =
        reasoningText.length > 0 ||
        (options?.requireDeepSeekReasoningContent === true && calls.length > 0);
      messages.push({
        content:
          text.length === 0 ? null : text.map((block) => block.text).join("\n"),
        ...(includeReasoningContent
          ? { reasoning_content: reasoningText }
          : {}),
        ...(calls.length > 0
          ? { tool_calls: calls.map((block) => providerToolCall(block, codec)) }
          : {}),
        role: "assistant",
      });
      continue;
    }
    if (message.role === "tool") {
      const result = message.content[0];
      if (!result || result.type !== "tool_result") {
        throw new TypeError("Canonical tool result is invalid.");
      }
      const wireName = codec.encode(result.name);
      messages.push({
        content:
          result.content.length > 0
            ? result.content
            : result.images && result.images.length > 0
              ? `Image returned by tool ${result.name}.`
              : "",
        name: wireName,
        role: "tool",
        tool_call_id: result.toolCallId,
      });
      if (result.images && result.images.length > 0) {
        pendingToolImages.push({
          content: [
            { text: `Image returned by tool ${result.name}:`, type: "text" },
            ...result.images.map((image) => ({
              image_url: { url: image.url },
              type: "image_url",
            })),
          ],
          role: "user",
        });
      }
      continue;
    }
    messages.push({
      content: asProviderMessageContent(
        message.content as readonly (ImageContentBlock | TextContentBlock)[],
      ),
      role: message.role,
    });
  }
  flushPendingToolImages();
  return messages;
}

function canAnnotateWithCacheControl(
  message: Record<string, unknown>,
): boolean {
  return (
    (typeof message.content === "string" && message.content.length > 0) ||
    (Array.isArray(message.content) && message.content.length > 0)
  );
}

function annotateMessageWithCacheControl(
  message: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof message.content === "string" && message.content.length > 0) {
    return {
      ...message,
      content: [
        {
          cache_control: EPHEMERAL_CACHE_CONTROL,
          text: message.content,
          type: "text",
        },
      ],
    };
  }
  if (Array.isArray(message.content) && message.content.length > 0) {
    const parts = (message.content as Record<string, unknown>[]).map(
      (part) => ({
        ...part,
      }),
    );
    const last = parts[parts.length - 1]!;
    last.cache_control = EPHEMERAL_CACHE_CONTROL;
    return { ...message, content: parts };
  }
  return message;
}

function providerToolChoice(
  choice: NonNullable<ModelRequest["toolChoice"]>,
  codec: WireToolNameCodec,
): Record<string, unknown> | string {
  if (typeof choice === "string") return choice;
  return {
    function: { name: codec.encode(choice.name) },
    type: "function",
  };
}

function providerToolOptions(
  request: ModelRequest,
  attachCacheControl: boolean,
  codec: WireToolNameCodec,
): Record<string, unknown> {
  // OpenAI and DeepSeek reject `tool_choice` with HTTP 400 whenever `tools` is
  // omitted or empty. Omit `tools`, `tool_choice`, and `parallel_tool_calls`
  // completely on answer-only requests.
  if (!request.tools || request.tools.length === 0) {
    return {};
  }
  const tools: Record<string, unknown>[] = request.tools.map((tool) => ({
    function: {
      description: tool.description,
      name: codec.encode(tool.name),
      parameters: tool.inputSchema,
    },
    type: "function",
  }));
  if (attachCacheControl && tools.length > 0) {
    tools[tools.length - 1]!.cache_control = EPHEMERAL_CACHE_CONTROL;
  }
  return {
    ...(request.parallelToolCalls !== undefined
      ? { parallel_tool_calls: request.parallelToolCalls }
      : {}),
    tool_choice:
      request.toolChoice !== undefined
        ? providerToolChoice(request.toolChoice, codec)
        : "auto",
    tools,
  };
}

function shouldDisableQwen3OllamaThinking(
  request: ModelRequest,
  endpoint: URL,
  routeId: string,
  forceDisableThinking = false,
): boolean {
  // Qwen 3 / Qwen 3.5 on Ollama defaults to thinking on. Disable thinking on:
  // - tool turns (so small local contexts do not exhaust output tokens on
  //   reasoning before emitting tool calls or the final answer),
  // - quick everyday turns requesting lighter reasoning (`reasoningEffort: "low"`),
  //   because Ollama's native `think` control is binary (`true` / `false`),
  // - an automatic stall retry after a thinking-only stall timeout.
  // Coding, research and thorough turns without tools (`reasoningEffort`
  // omitted or `"high"`) preserve thinking.
  if (
    !isOllamaOpenAiCompatibleRoute(endpoint, routeId) ||
    !isOllamaQwen3ThinkingModel(request.model)
  ) {
    return false;
  }
  return (
    forceDisableThinking ||
    Boolean(request.tools?.length) ||
    request.reasoningEffort === "low"
  );
}

function providerRequestBody(
  request: ModelRequest,
  extensions: Record<string, unknown>,
  endpoint: URL,
  routeId: string,
  codec: WireToolNameCodec,
  options?: { readonly forceDisableThinking?: boolean },
): Record<string, unknown> {
  const cacheEnabled = request.promptCache?.enabled === true;
  const useCacheBreakpoints =
    cacheEnabled &&
    isOpenRouterOrAnthropicModel(endpoint, routeId, request.model);
  const requireDeepSeekReasoningContent =
    (routeId === "deepseek" ||
      endpoint.hostname.toLowerCase() === "api.deepseek.com") &&
    /(?:reasoner|flash|v4-pro|r1|thinking)/iu.test(request.model);
  const messages = providerMessages(request.messages, codec, {
    requireDeepSeekReasoningContent,
  });

  if (useCacheBreakpoints) {
    // Mark the last system message for caching.
    let lastSystemIndex = -1;
    const nonSystemIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]?.role === "system") lastSystemIndex = i;
      else nonSystemIndices.push(i);
    }
    if (lastSystemIndex >= 0) {
      messages[lastSystemIndex] = annotateMessageWithCacheControl(
        messages[lastSystemIndex]!,
      );
    }
    // Mark the stable history boundary (last eligible message preceding the
    // latest turn so assistant tool-call turns with null content never drop
    // the cache breakpoint silently).
    for (let pos = nonSystemIndices.length - 2; pos >= 0; pos -= 1) {
      const boundaryIndex = nonSystemIndices[pos]!;
      if (canAnnotateWithCacheControl(messages[boundaryIndex]!)) {
        messages[boundaryIndex] = annotateMessageWithCacheControl(
          messages[boundaryIndex]!,
        );
        break;
      }
    }
  }

  const promptCacheExtensions: Record<string, unknown> =
    cacheEnabled && takesPromptCacheKey(endpoint, routeId)
      ? { prompt_cache_key: request.promptCache?.key ?? request.taskId }
      : {};
  const disableQwen3OllamaThinking = shouldDisableQwen3OllamaThinking(
    request,
    endpoint,
    routeId,
    options?.forceDisableThinking === true,
  );
  const ollamaReasoningEffortExtension: Record<string, unknown> =
    disableQwen3OllamaThinking
      ? { reasoning_effort: "none" }
      : isOllamaOpenAiCompatibleRoute(endpoint, routeId) &&
          isOllamaQwen3ThinkingModel(request.model) &&
          request.reasoningEffort === "high" &&
          options?.forceDisableThinking !== true &&
          !("reasoning_effort" in extensions)
        ? { reasoning_effort: "high" }
        : {};

  const isMistral =
    routeId === "mistral" ||
    endpoint.hostname.toLowerCase() === "api.mistral.ai";

  return {
    messages,
    ...promptCacheExtensions,
    ...extensions,
    ...ollamaReasoningEffortExtension,
    ...openAiReasoning(endpoint, request),
    model: request.model,
    ...providerToolOptions(request, useCacheBreakpoints, codec),
    stream: true,
    // Mistral's /v1/chat/completions rejects unknown fields such as stream_options
    // with HTTP 422 and already reports usage on the final streaming chunk.
    ...(isMistral ? {} : { stream_options: { include_usage: true } }),
  };
}

/**
 * OpenRouter reasoning controls are adapter-only. They never enter canonical
 * model state, and ordinary chat sends none unless the request asks for less.
 */
function openRouterReasoning(
  endpointProfileId: string,
  request: ModelRequest,
): Record<string, unknown> {
  if (endpointProfileId === "openrouter" && request.role === "verifier") {
    return { reasoning: { effort: "low", exclude: true } };
  }
  return request.reasoningEffort !== undefined &&
    (endpointProfileId === "openrouter" ||
      endpointProfileId.startsWith("openrouter-"))
    ? { reasoning: { effort: request.reasoningEffort } }
    : {};
}

/**
 * DeepSeek's own service, and AllModels, think hard unless told otherwise.
 * https://api-docs.deepseek.com/guides/thinking_mode
 */
function deepSeekReasoning(
  endpoint: URL,
  routeId: string,
  request: ModelRequest,
): Record<string, unknown> {
  if (routeId === "teyrin" && request.reasoningEffort !== undefined) {
    return { reasoning_effort: request.reasoningEffort };
  }
  const host = endpoint.hostname.toLowerCase();
  return request.reasoningEffort === "low" &&
    (host === "api.deepseek.com" ||
      (host === "api.allmodels.io" &&
        ALLMODELS_TAKES_LOW_EFFORT.test(request.model)))
    ? { reasoning_effort: "low" }
    : {};
}

/**
 * The AllModels families whose own listing says they take a low effort. Others
 * there take only "high", or list no efforts, and could refuse the request.
 * https://api.allmodels.io/or/models (checked 2026-12-31)
 */
const ALLMODELS_TAKES_LOW_EFFORT =
  /^(?:deepseek\/deepseek-v4\.1-flash(?!-ultrafast)|z-ai\/glm-5\.3|moonshotai\/kimi-k3\.1|qwen\/qwen4-)/iu;

/**
 * OpenAI's chat completions take tools for this model only with reasoning off.
 * https://developers.openai.com/api/docs/models/gpt-6-luna
 */
function openAiReasoning(
  endpoint: URL,
  request: ModelRequest,
): Record<string, unknown> {
  return endpoint.hostname.toLowerCase() === "api.openai.com" &&
    /^gpt-6-luna(?:-|$)/iu.test(request.model) &&
    Boolean(request.tools?.length)
    ? { reasoning_effort: "none" }
    : {};
}

/**
 * Preserve the reviewed per-request OpenRouter zero-retention controls exactly.
 * They are emitted only after the canonical requirements and endpoint profile
 * independently require and attest the condition.
 */
function openRouterDataPolicy(
  endpointProfileId: string,
  request: ModelRequest,
): Record<string, unknown> {
  return request.requirements.zeroRetention === true &&
    (endpointProfileId === "openrouter" ||
      endpointProfileId.startsWith("openrouter-zdr-"))
    ? {
        provider: { data_collection: "deny", zdr: true },
      }
    : {};
}

const NON_TERMINAL_FINISH_REASONS = new Set(["", "none", "null"]);
const ERROR_FINISH_REASONS = new Set([
  "abort",
  "error",
  "malformed_function_call",
  "network_error",
]);
const FILTERED_FINISH_REASONS = new Set([
  "content_filter",
  "recitation",
  "safety",
]);

function normaliseRawFinishReason(
  reason: string | null | undefined,
): string | undefined {
  if (typeof reason !== "string") return undefined;
  const trimmed = reason.trim().toLowerCase();
  if (NON_TERMINAL_FINISH_REASONS.has(trimmed)) return undefined;
  return trimmed;
}

function normaliseFinishReason(
  reason: string | null | undefined,
): ModelFinishReason {
  const normalized = normaliseRawFinishReason(reason);
  if (!normalized) return "unknown";
  if (
    normalized === "stop" ||
    normalized === "end_turn" ||
    normalized === "stop_sequence" ||
    normalized === "eos"
  ) {
    return "stop";
  }
  if (
    normalized === "length" ||
    normalized === "max_tokens" ||
    normalized === "model_length"
  ) {
    return "length";
  }
  if (
    normalized === "tool_calls" ||
    normalized === "tool_use" ||
    normalized === "function_call"
  ) {
    return "tool_call";
  }
  return "unknown";
}

function isNonNegativeTokenNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

function extractProviderReportedCostUsd(
  usage: OpenAiChunk["usage"],
): number | undefined {
  const cost =
    usage?.cost ??
    (usage as { estimated_cost?: unknown } | undefined)?.estimated_cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : undefined;
}

function ceilTokenCount(value: unknown): number | undefined {
  if (!isNonNegativeTokenNumber(value)) return undefined;
  return Math.ceil(value);
}

export function normaliseOpenAiUsage(usage: OpenAiChunk["usage"]): ModelUsage {
  const promptTokens = ceilTokenCount(usage?.prompt_tokens) ?? 0;
  const completionTokens = ceilTokenCount(usage?.completion_tokens) ?? 0;
  const cachedFromDetails = ceilTokenCount(
    usage?.prompt_tokens_details?.cached_tokens,
  );
  const cacheReadTokens =
    cachedFromDetails ??
    ceilTokenCount(usage?.cache_read_input_tokens) ??
    ceilTokenCount(usage?.prompt_cache_hit_tokens);
  const cacheCreationTokens = ceilTokenCount(
    usage?.cache_creation_input_tokens,
  );
  const reportedTotal = ceilTokenCount(usage?.total_tokens);
  return {
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    completionTokens,
    promptTokens,
    totalTokens: Math.max(
      reportedTotal ?? promptTokens + completionTokens,
      promptTokens + completionTokens,
    ),
  };
}

function mergeUsage(
  previous: ModelUsage,
  incoming: OpenAiChunk["usage"],
): ModelUsage {
  if (!incoming) return previous;
  const next = normaliseOpenAiUsage(incoming);
  const promptTokens = Math.max(previous.promptTokens, next.promptTokens);
  const completionTokens = Math.max(
    previous.completionTokens,
    next.completionTokens,
  );
  const cacheReadTokens =
    previous.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
      ? Math.max(previous.cacheReadTokens ?? 0, next.cacheReadTokens ?? 0)
      : undefined;
  const cacheCreationTokens =
    previous.cacheCreationTokens !== undefined ||
    next.cacheCreationTokens !== undefined
      ? Math.max(
          previous.cacheCreationTokens ?? 0,
          next.cacheCreationTokens ?? 0,
        )
      : undefined;
  return {
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    completionTokens,
    promptTokens,
    totalTokens: Math.max(
      previous.totalTokens,
      next.totalTokens,
      promptTokens + completionTokens,
    ),
  };
}

function extractReasoningDelta(delta: OpenAiChoice["delta"]): {
  readonly redacted?: boolean;
  readonly signature?: string;
  readonly text: string;
} {
  let text = "";
  let signature: string | undefined;
  let redacted = false;

  if (
    typeof delta?.reasoning_content === "string" &&
    delta.reasoning_content.length > 0
  ) {
    text = delta.reasoning_content;
  } else if (
    typeof delta?.reasoning === "string" &&
    delta.reasoning.length > 0
  ) {
    text = delta.reasoning;
  }

  const rawDetails = delta?.reasoning_details;
  const detailItems: readonly unknown[] | undefined = Array.isArray(rawDetails)
    ? rawDetails
    : rawDetails && typeof rawDetails === "object"
      ? [rawDetails]
      : undefined;
  if (detailItems) {
    const detailTexts: string[] = [];
    const acceptSignature = (candidate: unknown): void => {
      if (
        typeof candidate === "string" &&
        candidate.length > 0 &&
        candidate.length <= MODEL_THINKING_SIGNATURE_MAX_LENGTH
      ) {
        signature = candidate;
      }
    };
    for (const item of detailItems) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      acceptSignature(record.signature);
      if (record.type === "reasoning.encrypted") {
        redacted = true;
        acceptSignature(record.data);
        continue;
      }
      if (typeof record.text === "string" && record.text.length > 0) {
        detailTexts.push(record.text);
      } else if (
        typeof record.summary === "string" &&
        record.summary.length > 0
      ) {
        detailTexts.push(record.summary);
      }
    }
    if (!text && detailTexts.length > 0) {
      text = detailTexts.join("");
    }
  }

  return {
    ...(redacted ? { redacted: true } : {}),
    ...(signature ? { signature } : {}),
    text,
  };
}

function hasMeaningfulToolCallDeltas(
  deltas: readonly OpenAiToolCallDelta[] | null | undefined,
): boolean {
  if (!Array.isArray(deltas) || deltas.length === 0) return false;
  return deltas.some((delta) => {
    if (typeof delta.id === "string" && delta.id.length > 0) return true;
    if (
      typeof delta.function?.name === "string" &&
      delta.function.name.length > 0
    ) {
      return true;
    }
    const args = delta.function?.arguments;
    if (typeof args === "string" && args.length > 0) return true;
    if (args !== null && args !== undefined && typeof args === "object") {
      return true;
    }
    return false;
  });
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface ToolCallState {
  argumentsJson: string;
  bufferedArguments: string;
  canonicalName?: string;
  readonly id: string;
  readonly index: number;
  /** Provider-local correlation only; it never leaves this adapter. */
  readonly providerId: string;
  startedEmitted: boolean;
  wireName: string;
}

interface ObservedOutput {
  readonly events: readonly ModelEvent[];
  readonly text?: { readonly index: number; readonly value: string };
}

class OpenAiToolCallAccumulator {
  readonly #allowMissingToolCallId: boolean;
  readonly #codec: WireToolNameCodec;
  readonly #definitions?: ReadonlyMap<string, ModelToolDefinition>;
  readonly #states = new Map<number, ToolCallState>();
  #completion = "";
  #finishReason: ModelFinishReason = "unknown";
  #lastToolIndex: number | undefined;
  #terminal = false;
  #textIndex = 0;
  #thinking = "";
  #thinkingIndex = 0;
  #thinkingRedacted = false;
  #thinkingSignature: string | undefined;
  #totalArgumentBytes = 0;

  constructor(
    private readonly request: ModelRequest,
    codec: WireToolNameCodec,
    options?: { readonly allowMissingToolCallId?: boolean },
  ) {
    this.#codec = codec;
    this.#allowMissingToolCallId = options?.allowMissingToolCallId === true;
    if (request.tools) {
      this.#definitions = new Map(
        request.tools.map((definition) => [definition.name, definition]),
      );
    }
  }

  get finishReason(): ModelFinishReason {
    return this.#finishReason;
  }

  /**
   * Some OpenAI-compatible proxies (AllModels / vLLM / SGLang) stream complete
   * tool calls and terminate with `data: [DONE]` while omitting a separate
   * `finish_reason: "tool_calls"` chunk. Infer `"tool_call"` ONLY when `[DONE]`
   * arrived and every accumulated call has a declared name and complete,
   * parseable JSON object arguments (or empty arguments). Truncated JSON or
   * text-only streams still fail closed.
   */
  inferToolCallFinishOnDone(): boolean {
    if (this.#terminal || this.#finishReason !== "unknown") return false;
    if (this.#states.size === 0 || !this.#definitions) return false;
    for (const state of this.#states.values()) {
      const canonicalName =
        state.canonicalName ?? this.#codec.decode(state.wireName);
      if (!canonicalName || !this.#definitions.has(canonicalName)) {
        return false;
      }
      const trimmed = state.argumentsJson.trim();
      if (trimmed.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed) as unknown;
        } catch {
          return false;
        }
        if (!isPlainJsonObject(parsed)) {
          return false;
        }
      }
    }
    this.#terminal = true;
    this.#finishReason = "tool_call";
    return true;
  }

  observe(chunk: OpenAiChunk): ObservedOutput {
    if (chunk.choices && chunk.choices.length > 1) {
      throw new Error("Provider emitted multiple completion choices.");
    }
    const choice = chunk.choices?.[0];
    if (!choice) return { events: [] };
    if (
      choice.index !== undefined &&
      choice.index !== null &&
      choice.index !== 0
    ) {
      throw new Error("Provider emitted an unsupported completion choice.");
    }

    const toolCalls = choice.delta?.tool_calls;
    const text = choice.delta?.content;
    const hasText = typeof text === "string" && text.length > 0;
    const reasoning = extractReasoningDelta(choice.delta);
    const hasReasoningText = reasoning.text.length > 0;
    const hasReasoning = hasReasoningText || reasoning.signature !== undefined;
    const hasMeaningfulToolCalls = hasMeaningfulToolCallDeltas(toolCalls);
    const rawFinishReason = normaliseRawFinishReason(choice.finish_reason);
    if (rawFinishReason !== undefined) {
      if (ERROR_FINISH_REASONS.has(rawFinishReason)) {
        throw new Error("Provider emitted an in-stream error.");
      }
      if (FILTERED_FINISH_REASONS.has(rawFinishReason)) {
        throw new Error("Provider filtered the response stream.");
      }
    }
    const hasFinishReason = rawFinishReason !== undefined;
    const finishReason = hasFinishReason
      ? normaliseFinishReason(rawFinishReason)
      : "unknown";
    if (
      this.#terminal &&
      !hasText &&
      !hasReasoningText &&
      !hasMeaningfulToolCalls
    ) {
      // OpenAI-compatible proxies (OpenRouter, AllModels, vLLM, LiteLLM) often
      // append trailing accounting/keepalive, empty tool_call placeholders,
      // reasoning signature metadata, or repeated finish_reason frames right
      // before [DONE]. Only real output after terminal is invalid.
      if (reasoning.signature !== undefined && !this.#thinkingSignature) {
        this.#thinkingSignature = reasoning.signature;
      }
      if (reasoning.redacted === true) {
        this.#thinkingRedacted = true;
      }
      return { events: [] };
    }
    const hasOutput =
      hasText || hasReasoningText || hasMeaningfulToolCalls || hasFinishReason;
    if (this.#terminal && hasOutput) {
      throw new Error("Provider emitted output after a terminal event.");
    }

    const events: ModelEvent[] = [];
    if (hasReasoning) {
      if (reasoning.text.length > 0) {
        this.#thinking += reasoning.text;
      }
      if (reasoning.signature !== undefined) {
        this.#thinkingSignature = reasoning.signature;
      }
      if (reasoning.redacted === true) {
        this.#thinkingRedacted = true;
      }
      const thinkingEvent = {
        delta: reasoning.text,
        index: this.#thinkingIndex,
        requestId: this.request.id,
        ...(reasoning.signature ? { signature: reasoning.signature } : {}),
        type: "thinking_delta" as const,
      };
      this.#thinkingIndex += 1;
      assertModelEvent(thinkingEvent);
      events.push(thinkingEvent);
    }
    if (toolCalls && toolCalls.length > 0) {
      events.push(...this.observeToolCalls(toolCalls));
    }
    let textEvent: ObservedOutput["text"];
    if (text) {
      this.#completion += text;
      textEvent = { index: this.#textIndex, value: text };
      this.#textIndex += 1;
    }
    if (hasFinishReason) {
      if (this.#terminal) {
        throw new Error("Provider emitted multiple terminal events.");
      }
      this.#terminal = true;
      this.#finishReason = finishReason;
    }
    return {
      events,
      ...(textEvent ? { text: textEvent } : {}),
    };
  }

  finalize(): {
    readonly argumentTokens: number;
    readonly content: readonly ModelAssistantContentBlock[];
    readonly deferredEvents: readonly ModelEvent[];
    readonly finishReason: ModelFinishReason;
    readonly toolCalls: readonly {
      readonly index: number;
      readonly toolCall: ModelToolCallContentBlock;
    }[];
  } {
    const states = [...this.#states.values()].sort(
      (left, right) => left.index - right.index,
    );
    this.assertCompletionPolicy(states.length);
    if (states.length === 0 && this.#finishReason === "tool_call") {
      throw new Error("Provider declared tool calls without a call.");
    }
    if (states.length > 0 && this.#finishReason !== "tool_call") {
      throw new Error("Provider tool calls do not match the finish reason.");
    }

    const deferredEvents: ModelEvent[] = [];
    const calls: ModelToolCallContentBlock[] = [];
    const toolCalls: { index: number; toolCall: ModelToolCallContentBlock }[] =
      [];
    for (const state of states) {
      if (!state.startedEmitted) {
        this.emitStartedIfReady(state, deferredEvents, true);
      }
      const canonicalName =
        state.canonicalName ?? this.#codec.decode(state.wireName);
      const definition = canonicalName
        ? this.#definitions?.get(canonicalName)
        : undefined;
      if (!canonicalName || !definition) {
        throw new Error("Provider requested an unavailable tool.");
      }
      const safeArgumentsJson = normaliseToolArgumentsForLoop(
        state.argumentsJson,
      );
      const call: ModelToolCallContentBlock = {
        argumentsJson: safeArgumentsJson,
        id: state.id,
        name: canonicalName,
        type: "tool_call",
      };
      assertModelToolCallContentBlock(call);
      calls.push(call);
      toolCalls.push({ index: state.index, toolCall: call });
    }

    const content: ModelAssistantContentBlock[] = [];
    if (
      this.#thinking.length > 0 ||
      this.#thinkingSignature !== undefined ||
      this.#thinkingRedacted
    ) {
      const thinkingBlock: ThinkingContentBlock = {
        ...(this.#thinkingRedacted ? { redacted: true } : {}),
        ...(this.#thinkingSignature
          ? { signature: this.#thinkingSignature }
          : {}),
        thinking: this.#thinking,
        type: "thinking",
      };
      content.push(thinkingBlock);
    }
    if (this.#completion) {
      content.push({ text: this.#completion, type: "text" });
    }
    content.push(...calls);
    return {
      argumentTokens: calls.reduce(
        (total, call) => total + estimateTextTokens(call.argumentsJson),
        0,
      ),
      content,
      deferredEvents,
      finishReason: this.#finishReason,
      toolCalls,
    };
  }

  private assertNewToolCallPolicy(name: string, currentCount: number): void {
    const choice = this.request.toolChoice;
    if (choice === "none") {
      throw new Error("Provider emitted a tool call when tool choice is none.");
    }
    if (typeof choice === "object" && choice.name !== name) {
      throw new Error(
        "Provider emitted a tool call outside the selected tool.",
      );
    }
    if (this.request.parallelToolCalls === false && currentCount > 1) {
      throw new Error("Provider emitted parallel tool calls when disabled.");
    }
  }

  private assertCompletionPolicy(callCount: number): void {
    const choice = this.request.toolChoice;
    if (choice === "none" && callCount > 0) {
      throw new Error("Provider emitted a tool call when tool choice is none.");
    }
    if (
      (choice === "required" || typeof choice === "object") &&
      callCount === 0
    ) {
      throw new Error("Provider did not satisfy the required tool choice.");
    }
    if (this.request.parallelToolCalls === false && callCount > 1) {
      throw new Error("Provider emitted parallel tool calls when disabled.");
    }
  }

  private hasMatchingToolPrefix(prefix: string): boolean {
    if (!this.#definitions) return false;
    return this.#codec.hasWirePrefix(prefix);
  }

  private emitStartedIfReady(
    state: ToolCallState,
    events: ModelEvent[],
    forceFinal: boolean,
  ): void {
    if (state.startedEmitted || !this.#definitions) return;
    const canonicalName = this.#codec.decode(state.wireName);
    if (!canonicalName || !this.#definitions.has(canonicalName)) {
      if (forceFinal || !this.hasMatchingToolPrefix(state.wireName)) {
        throw new Error("Provider requested an unavailable tool.");
      }
      return;
    }
    // If another declared tool starts with this exact wire name (e.g. `foo` and
    // `foo__bar`) and we are not finalizing yet with no arguments received,
    // wait until either arguments arrive or finalize() runs.
    const hasLongerMatch = this.#codec.hasLongerWireName(state.wireName);
    if (hasLongerMatch && !forceFinal && state.bufferedArguments.length === 0) {
      return;
    }
    this.assertNewToolCallPolicy(canonicalName, this.#states.size);
    state.canonicalName = canonicalName;
    state.startedEmitted = true;
    const started = {
      index: state.index,
      name: canonicalName,
      requestId: this.request.id,
      toolCallId: state.id,
      type: "response.tool_call.started" as const,
    };
    assertModelEvent(started);
    events.push(started);
    if (state.bufferedArguments.length > 0) {
      const buffered = state.bufferedArguments;
      state.bufferedArguments = "";
      const deltaEvent = {
        delta: buffered,
        index: state.index,
        requestId: this.request.id,
        toolCallId: state.id,
        type: "response.tool_call.arguments.delta" as const,
      };
      assertModelEvent(deltaEvent);
      events.push(deltaEvent);
    }
  }

  private resolveToolCallIndex(delta: OpenAiToolCallDelta): number {
    if (delta.index !== undefined && delta.index !== null) {
      return delta.index;
    }
    if (this.#lastToolIndex === undefined) {
      return 0;
    }
    const lastState = this.#states.get(this.#lastToolIndex);
    if (!lastState) {
      return 0;
    }
    const hasDistinctNewId =
      typeof delta.id === "string" &&
      delta.id.length > 0 &&
      delta.id !== lastState.providerId;
    const hasNewCallName =
      lastState.startedEmitted &&
      typeof delta.function?.name === "string" &&
      delta.function.name.length > 0;
    if (hasDistinctNewId || hasNewCallName) {
      return this.#lastToolIndex + 1;
    }
    return this.#lastToolIndex;
  }

  private observeToolCalls(
    deltas: readonly OpenAiToolCallDelta[],
  ): readonly ModelEvent[] {
    if (!this.#definitions) {
      throw new Error(
        "Provider emitted a tool call without an offered manifest.",
      );
    }
    const events: ModelEvent[] = [];
    for (const delta of deltas) {
      const resolvedIndex = this.resolveToolCallIndex(delta);
      if (
        !Number.isSafeInteger(resolvedIndex) ||
        resolvedIndex < 0 ||
        resolvedIndex >= MODEL_TOOL_PROTOCOL_LIMITS.maxCalls
      ) {
        throw new Error("Provider emitted an invalid tool-call index.");
      }
      this.#lastToolIndex = resolvedIndex;
      const existing = this.#states.get(resolvedIndex);
      if (!existing) {
        if (this.#states.size >= MODEL_TOOL_PROTOCOL_LIMITS.maxCalls) {
          throw new Error("Provider emitted too many tool calls.");
        }
        const rawProviderId = delta.id;
        const hasProviderId = isProviderToolCallId(rawProviderId);
        if (
          (!hasProviderId && !this.#allowMissingToolCallId) ||
          (typeof delta.type === "string" &&
            delta.type !== "" &&
            delta.type !== "function")
        ) {
          throw new Error("Provider emitted an incomplete tool-call start.");
        }
        const canonicalId = canonicalToolCallId(this.request.id, resolvedIndex);
        const providerId = hasProviderId ? rawProviderId : canonicalId;
        const initialName =
          typeof delta.function?.name === "string" ? delta.function.name : "";
        if (
          initialName.length > 0 &&
          !this.#codec.decode(initialName) &&
          !this.hasMatchingToolPrefix(initialName)
        ) {
          throw new Error("Provider requested an unavailable tool.");
        }
        if (
          [...this.#states.values()].some(
            (state) => state.providerId === providerId,
          )
        ) {
          throw new Error("Provider emitted a duplicate tool-call ID.");
        }
        const state: ToolCallState = {
          argumentsJson: "",
          bufferedArguments: "",
          id: canonicalId,
          index: resolvedIndex,
          providerId,
          startedEmitted: false,
          wireName: initialName,
        };
        this.#states.set(resolvedIndex, state);
        if (this.request.parallelToolCalls === false && this.#states.size > 1) {
          throw new Error(
            "Provider emitted parallel tool calls when disabled.",
          );
        }
        this.appendArguments(state, delta.function?.arguments, events);
        this.emitStartedIfReady(state, events, false);
        continue;
      }

      if (
        (typeof delta.id === "string" &&
          delta.id !== "" &&
          delta.id !== existing.providerId) ||
        (typeof delta.type === "string" &&
          delta.type !== "" &&
          delta.type !== "function")
      ) {
        throw new Error("Provider changed a streamed tool-call identity.");
      }
      const nameChunk = delta.function?.name;
      if (typeof nameChunk === "string" && nameChunk.length > 0) {
        if (!existing.startedEmitted) {
          if (nameChunk !== existing.wireName) {
            existing.wireName += nameChunk;
          }
          if (
            !this.#codec.decode(existing.wireName) &&
            !this.hasMatchingToolPrefix(existing.wireName)
          ) {
            throw new Error("Provider requested an unavailable tool.");
          }
        } else if (nameChunk !== existing.wireName) {
          throw new Error("Provider changed a streamed tool-call identity.");
        }
      }
      this.appendArguments(existing, delta.function?.arguments, events);
      this.emitStartedIfReady(existing, events, false);
    }
    return events;
  }

  private appendArguments(
    state: ToolCallState,
    rawArgumentsDelta: Record<string, unknown> | string | null | undefined,
    events: ModelEvent[],
  ): void {
    const argumentsDelta =
      typeof rawArgumentsDelta === "string"
        ? rawArgumentsDelta
        : isPlainJsonObject(rawArgumentsDelta)
          ? JSON.stringify(rawArgumentsDelta)
          : undefined;
    if (argumentsDelta === undefined) return;
    const bytes = Buffer.byteLength(argumentsDelta, "utf8");
    if (
      Buffer.byteLength(state.argumentsJson, "utf8") + bytes >
        MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall ||
      this.#totalArgumentBytes + bytes >
        MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesTotal
    ) {
      throw new Error("Provider tool-call arguments exceed approved limits.");
    }
    state.argumentsJson += argumentsDelta;
    this.#totalArgumentBytes += bytes;
    if (!argumentsDelta) return;
    if (!state.startedEmitted) {
      state.bufferedArguments += argumentsDelta;
      return;
    }
    const delta = {
      delta: argumentsDelta,
      index: state.index,
      requestId: this.request.id,
      toolCallId: state.id,
      type: "response.tool_call.arguments.delta" as const,
    };
    assertModelEvent(delta);
    events.push(delta);
  }
}

const MAX_REASONING_DETAILS_ITEMS = 4_096;
const KEEPALIVE_SSE_EVENTS = new Set(["heartbeat", "keepalive", "ping"]);

function hasProviderStreamError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const error = (value as Record<string, unknown>).error;
  return (
    error !== undefined && error !== null && error !== false && error !== ""
  );
}

function hasPopulatedForbiddenDeltaField(
  delta: Record<string, unknown>,
): boolean {
  for (const key of FORBIDDEN_OPENAI_DELTA_FIELDS) {
    if (!(key in delta)) continue;
    const value = delta[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    return true;
  }
  return false;
}

function isOpenAiChunk(
  value: unknown,
  strictToolProtocol: boolean,
): value is OpenAiChunk {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.choices !== undefined &&
    record.choices !== null &&
    !Array.isArray(record.choices)
  ) {
    return false;
  }
  if (
    record.usage !== undefined &&
    record.usage !== null &&
    (typeof record.usage !== "object" || Array.isArray(record.usage))
  ) {
    return false;
  }
  for (const choice of (record.choices ?? []) as unknown[]) {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
      return false;
    }
    const choiceRecord = choice as Record<string, unknown>;
    if (
      choiceRecord.index !== undefined &&
      choiceRecord.index !== null &&
      (!Number.isSafeInteger(choiceRecord.index) ||
        (choiceRecord.index as number) < 0)
    ) {
      return false;
    }
    if (choiceRecord.delta !== undefined && choiceRecord.delta !== null) {
      if (
        !choiceRecord.delta ||
        typeof choiceRecord.delta !== "object" ||
        Array.isArray(choiceRecord.delta)
      ) {
        return false;
      }
      const delta = choiceRecord.delta as Record<string, unknown>;
      if (strictToolProtocol && hasPopulatedForbiddenDeltaField(delta)) {
        return false;
      }
      for (const key of [
        "content",
        "reasoning",
        "reasoning_content",
        "refusal",
      ] as const) {
        const item = delta[key];
        if (item !== undefined && item !== null && typeof item !== "string") {
          return false;
        }
      }
      if (
        delta.role !== undefined &&
        delta.role !== null &&
        typeof delta.role !== "string"
      ) {
        return false;
      }
      if (
        delta.reasoning_details !== undefined &&
        delta.reasoning_details !== null
      ) {
        const isBoundedArray =
          Array.isArray(delta.reasoning_details) &&
          delta.reasoning_details.length <= MAX_REASONING_DETAILS_ITEMS;
        if (!isBoundedArray && !isPlainJsonObject(delta.reasoning_details)) {
          return false;
        }
      }
      if (
        delta.tool_calls !== undefined &&
        delta.tool_calls !== null &&
        !Array.isArray(delta.tool_calls)
      ) {
        return false;
      }
      for (const call of (delta.tool_calls ?? []) as unknown[]) {
        if (!call || typeof call !== "object" || Array.isArray(call)) {
          return false;
        }
        const callRecord = call as Record<string, unknown>;
        if (
          callRecord.index !== undefined &&
          callRecord.index !== null &&
          (!Number.isSafeInteger(callRecord.index) ||
            (callRecord.index as number) < 0)
        ) {
          return false;
        }
        for (const key of ["id", "type"] as const) {
          if (
            callRecord[key] !== undefined &&
            callRecord[key] !== null &&
            typeof callRecord[key] !== "string"
          ) {
            return false;
          }
        }
        if (callRecord.function !== undefined && callRecord.function !== null) {
          if (
            !callRecord.function ||
            typeof callRecord.function !== "object" ||
            Array.isArray(callRecord.function)
          ) {
            return false;
          }
          const functionRecord = callRecord.function as Record<string, unknown>;
          if (
            functionRecord.name !== undefined &&
            functionRecord.name !== null &&
            typeof functionRecord.name !== "string"
          ) {
            return false;
          }
          if (
            functionRecord.arguments !== undefined &&
            functionRecord.arguments !== null &&
            typeof functionRecord.arguments !== "string" &&
            !isPlainJsonObject(functionRecord.arguments)
          ) {
            return false;
          }
        }
      }
    }
    if (
      choiceRecord.finish_reason !== undefined &&
      choiceRecord.finish_reason !== null &&
      typeof choiceRecord.finish_reason !== "string"
    ) {
      return false;
    }
  }
  const usageRecord = record.usage as
    Record<string, unknown> | undefined | null;
  if (usageRecord) {
    for (const key of [
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
      "completion_tokens",
      "prompt_cache_hit_tokens",
      "prompt_cache_miss_tokens",
      "prompt_tokens",
      "total_tokens",
    ] as const) {
      const token = usageRecord[key];
      if (
        token !== undefined &&
        token !== null &&
        !isNonNegativeTokenNumber(token)
      ) {
        return false;
      }
    }
    if (
      usageRecord.prompt_tokens_details !== undefined &&
      usageRecord.prompt_tokens_details !== null
    ) {
      if (
        typeof usageRecord.prompt_tokens_details !== "object" ||
        Array.isArray(usageRecord.prompt_tokens_details)
      ) {
        return false;
      }
      const cached = (
        usageRecord.prompt_tokens_details as Record<string, unknown>
      ).cached_tokens;
      if (
        cached !== undefined &&
        cached !== null &&
        !isNonNegativeTokenNumber(cached)
      ) {
        return false;
      }
    }
  }
  return true;
}

function assertNoProviderStreamError(value: unknown): void {
  if (hasProviderStreamError(value)) {
    // Keep raw provider prose out of the model-facing contract, but carry
    // closed identifiers (code/type/status) so the owner-facing boundary can
    // name the failure instead of collapsing it to a generic message.
    const summary = summariseProviderStreamError(value);
    throw new Error(
      summary
        ? `Provider emitted an in-stream error. (${summary})`
        : "Provider emitted an in-stream error.",
    );
  }
}

function isKeepaliveSseFrame(
  eventName: string | undefined,
  payload: string,
): boolean {
  if (payload === "" || payload.startsWith(":")) return true;
  if (
    eventName !== undefined &&
    KEEPALIVE_SSE_EVENTS.has(eventName.trim().toLowerCase())
  ) {
    return true;
  }
  return false;
}

function isErrorSseFrame(eventName: string | undefined): boolean {
  return eventName !== undefined && eventName.trim().toLowerCase() === "error";
}

function providerStreamFrameError(payload: string): Error {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    parsed = undefined;
  }
  const summary = summariseProviderStreamError(parsed);
  return new Error(
    summary
      ? `Provider emitted an in-stream error. (${summary})`
      : "Provider emitted an in-stream error.",
  );
}

function chunkHasPostDoneOutput(chunk: OpenAiChunk): boolean {
  if (!chunk.choices || chunk.choices.length === 0) return false;
  if (chunk.choices.length > 1) return true;
  const choice = chunk.choices[0];
  if (!choice) return false;
  if (
    choice.index !== undefined &&
    choice.index !== null &&
    choice.index !== 0
  ) {
    return true;
  }
  const text = choice.delta?.content;
  if (typeof text === "string" && text.length > 0) return true;
  const reasoning = extractReasoningDelta(choice.delta);
  if (reasoning.text.length > 0) return true;
  if (hasMeaningfulToolCallDeltas(choice.delta?.tool_calls)) return true;
  return false;
}

async function assertNotJsonErrorResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.startsWith("application/json")) return;
  if (!response.body) {
    throw new Error("Provider returned an empty streaming response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = signal
        ? await awaitProviderAbort(reader.read(), signal)
        : await reader.read();
      if (next.done || !next.value) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        throw new Error("Provider stream exceeds approved limits (event).");
      }
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(combined)) as unknown;
  } catch {
    throw new Error("Provider emitted an invalid streaming event.");
  }
  assertNoProviderStreamError(parsed);
  throw new Error("Provider emitted an invalid streaming event.");
}

function createAdapter(
  route: ProviderRoute,
  fetchImplementation: FetchImplementation,
  adapterOptions?: { readonly thinkingStallTimeoutMs?: number },
): ProviderAdapter {
  const endpointUrl = ensureEndpoint(route.endpoint);
  const endpoint = endpointUrl.toString();
  const configuredThinkingStallTimeoutMs = resolveThinkingStallTimeoutMs(
    adapterOptions?.thinkingStallTimeoutMs,
  );
  const isOllamaRoute = isOllamaOpenAiCompatibleRoute(endpointUrl, route.id);

  return {
    route: { ...route, endpoint },
    async *stream(request, credentials, options) {
      assertModelRequest(request);
      if (!credentials.apiKey) {
        throw new TypeError(
          "A request-scoped provider credential is required.",
        );
      }
      const requestThinkingStallTimeoutMs =
        resolveRequestThinkingStallTimeoutMs({
          configuredTimeoutMs: configuredThinkingStallTimeoutMs,
          invocationTimeoutMs: options?.thinkingStallTimeoutMs,
          reasoningEffort: request.reasoningEffort,
        });

      const codec = createWireToolNameCodec(request.tools, request.messages);
      const tokenLimitExtension: Record<string, unknown> =
        options?.maxCompletionTokens !== undefined
          ? (() => {
              const capped = outboundCompletionTokenLimit(
                endpointUrl,
                route.id,
                request.model,
                options.maxCompletionTokens,
              );
              return usesMaxCompletionTokens(request.model)
                ? { max_completion_tokens: capped }
                : { max_tokens: capped };
            })()
          : {};
      const isQwen3OllamaThinkingEnabled =
        isOllamaRoute &&
        isOllamaQwen3ThinkingModel(request.model) &&
        !shouldDisableQwen3OllamaThinking(request, endpointUrl, route.id);
      let startedEmitted = false;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const forceDisableThinking = attempt > 0;
        const canRetryThinkingStall =
          attempt === 0 &&
          isQwen3OllamaThinkingEnabled &&
          requestThinkingStallTimeoutMs > 0;
        const attemptController = canRetryThinkingStall
          ? new AbortController()
          : undefined;
        const forwardUserAbort = () => {
          attemptController?.abort(
            options?.signal?.reason ??
              new Error("Provider stream was cancelled."),
          );
        };
        if (attemptController && options?.signal) {
          if (options.signal.aborted) {
            forwardUserAbort();
          } else {
            options.signal.addEventListener("abort", forwardUserAbort, {
              once: true,
            });
          }
        }
        const effectiveSignal = attemptController?.signal ?? options?.signal;
        const thinkingStallGuard = createThinkingStallGuard({
          abortAttempt: (reason) => attemptController?.abort(reason),
          enabled: canRetryThinkingStall,
          isParentAborted: () => options?.signal?.aborted === true,
          timeoutMs: requestThinkingStallTimeoutMs,
        });

        try {
          const fetchPromise = fetchImplementation(endpoint, {
            body: JSON.stringify(
              providerRequestBody(
                request,
                tokenLimitExtension,
                endpointUrl,
                route.id,
                codec,
                { forceDisableThinking },
              ),
            ),
            headers: {
              Authorization: "Bearer " + credentials.apiKey,
              "Content-Type": "application/json",
            },
            method: "POST",
            signal: effectiveSignal,
          });
          const response = effectiveSignal
            ? await awaitProviderAbort(fetchPromise, effectiveSignal)
            : await fetchPromise;
          if (!response.ok) {
            throw await createProviderHttpError(response, effectiveSignal);
          }
          if (!response.body) {
            throw new Error("Provider returned an empty streaming response.");
          }
          await assertNotJsonErrorResponse(
            response,
            GENERIC_LIMITS.maxEventBytes,
            effectiveSignal,
          );

          if (!startedEmitted) {
            const started = {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: route.id,
              requestId: request.id,
              type: "response.started" as const,
            };
            assertModelEvent(started);
            startedEmitted = true;
            yield started;
          }

          const accumulator = new OpenAiToolCallAccumulator(request, codec, {
            allowMissingToolCallId: isOllamaRoute,
          });
          const strictToolProtocol = request.tools !== undefined;
          let chunks = 0;
          let sawDone = false;
          let providerReportedCostUsd: number | undefined;
          let usage: ModelUsage = {
            completionTokens: 0,
            promptTokens: 0,
            totalTokens: 0,
          };
          for await (const frame of readSseEvents(
            response.body,
            GENERIC_LIMITS,
            effectiveSignal,
          )) {
            if (isErrorSseFrame(frame.event)) {
              throw providerStreamFrameError(frame.data);
            }
            const payload = frame.data;
            chunks += 1;
            if (chunks > GENERIC_LIMITS.maxChunks) {
              throw new Error("Provider stream exceeds approved limits.");
            }
            if (isKeepaliveSseFrame(frame.event, payload)) continue;
            if (payload === "[DONE]") {
              thinkingStallGuard.clear();
              if (!strictToolProtocol) {
                sawDone = true;
                break;
              }
              if (sawDone) {
                if (accumulator.finishReason !== "unknown") continue;
                throw new Error(
                  "Provider emitted multiple stream terminal markers.",
                );
              }
              sawDone = true;
              continue;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(payload) as unknown;
            } catch {
              if (strictToolProtocol && sawDone) {
                throw new Error(
                  "Provider emitted output after a stream terminal marker.",
                );
              }
              throw new Error("Provider emitted an invalid streaming event.");
            }
            assertNoProviderStreamError(parsed);
            if (!isOpenAiChunk(parsed, strictToolProtocol)) {
              if (strictToolProtocol && sawDone) {
                throw new Error(
                  "Provider emitted output after a stream terminal marker.",
                );
              }
              throw new Error("Provider emitted an invalid streaming event.");
            }
            const chunk = parsed;
            if (strictToolProtocol && sawDone) {
              if (chunkHasPostDoneOutput(chunk)) {
                throw new Error(
                  "Provider emitted output after a stream terminal marker.",
                );
              }
              if (chunk.usage) {
                usage = mergeUsage(usage, chunk.usage);
                if (!isOllamaRoute) {
                  const reported = extractProviderReportedCostUsd(chunk.usage);
                  if (reported !== undefined)
                    providerReportedCostUsd = reported;
                }
              }
              continue;
            }
            const observed = accumulator.observe(chunk);
            const hasAnswerOrTool =
              observed.text !== undefined ||
              observed.events.some(
                (event) => event.type !== "thinking_delta",
              ) ||
              hasMeaningfulToolCallDeltas(
                chunk.choices?.[0]?.delta?.tool_calls,
              );
            if (hasAnswerOrTool) {
              thinkingStallGuard.markOutput();
            } else if (
              observed.events.some((event) => event.type === "thinking_delta")
            ) {
              if (thinkingStallGuard.noteThinking()) {
                throw new OllamaThinkingStallError();
              }
            }
            if (accumulator.finishReason !== "unknown") {
              thinkingStallGuard.clear();
            }
            for (const event of observed.events) yield event;
            if (observed.text) {
              const delta = {
                delta: { text: observed.text.value, type: "text" as const },
                index: observed.text.index,
                requestId: request.id,
                type: "response.delta" as const,
              };
              assertModelEvent(delta);
              yield delta;
            }
            if (chunk.usage) {
              usage = mergeUsage(usage, chunk.usage);
              if (!isOllamaRoute) {
                const reported = extractProviderReportedCostUsd(chunk.usage);
                if (reported !== undefined) providerReportedCostUsd = reported;
              }
            }
          }
          thinkingStallGuard.clear();

          if (sawDone && accumulator.finishReason === "unknown") {
            accumulator.inferToolCallFinishOnDone();
          }
          if (strictToolProtocol && accumulator.finishReason === "unknown") {
            throw new Error("Provider stream ended without a terminal event.");
          }
          const final = accumulator.finalize();
          for (const deferred of final.deferredEvents) yield deferred;
          usage = toolUsageFloor(usage, final.argumentTokens);
          if (
            usage.completionTokens > GENERIC_LIMITS.maxCompletionTokens ||
            completionFloor(final.content, final.argumentTokens) >
              GENERIC_LIMITS.maxCompletionTokens
          ) {
            throw new Error(
              "Provider completion exceeds approved token limit.",
            );
          }
          for (const toolCall of final.toolCalls) {
            yield toolCallCompletedEvent(
              request.id,
              toolCall.index,
              toolCall.toolCall,
            );
          }
          const completed = {
            content: final.content,
            finishReason: final.finishReason,
            model: request.model,
            occurredAt: new Date().toISOString(),
            provider: route.id,
            requestId: request.id,
            type: "response.completed" as const,
            usage,
          };
          assertModelEvent(completed);
          if (providerReportedCostUsd !== undefined) {
            attachProviderReportedCostUsd(completed, providerReportedCostUsd);
          }
          yield completed;
          break;
        } catch (error) {
          if (
            canRetryThinkingStall &&
            (error instanceof OllamaThinkingStallError ||
              thinkingStallGuard.isStalled()) &&
            !thinkingStallGuard.hasOutput() &&
            options?.signal?.aborted !== true
          ) {
            continue;
          }
          throw error;
        } finally {
          thinkingStallGuard.clear();
          if (attemptController) {
            options?.signal?.removeEventListener("abort", forwardUserAbort);
            attemptController.abort();
          }
        }
      }
    },
  };
}

function createBoundedProviderAdapterInternal(
  options: OpenAiCompatibleBoundedAdapterOptions,
): ProviderAdapter {
  const policy = options.policy;
  assertModelExecutionPolicyV2(policy);
  if (
    options.cloudIdleTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.cloudIdleTimeoutMs) ||
      options.cloudIdleTimeoutMs < 1)
  ) {
    throw new TypeError(
      "Provider cloudIdleTimeoutMs must be a positive integer.",
    );
  }
  const configuredCloudIdleTimeoutMs =
    options.cloudIdleTimeoutMs ?? DEFAULT_CLOUD_STREAM_IDLE_TIMEOUT_MS;
  const configuredThinkingStallTimeoutMs = resolveThinkingStallTimeoutMs(
    options.thinkingStallTimeoutMs,
  );
  const { endpointProfile, limits } = policy;
  const endpoint = ensureEndpoint(endpointProfile.endpoint);
  const fetchImplementation =
    options.ollamaContextTokensFor &&
    isOllamaOpenAiCompatibleRoute(endpoint, endpointProfile.id)
      ? createOllamaChatFetch({
          contextTokensFor: options.ollamaContextTokensFor,
          disableThinkingStallRetry: true,
          ...(options.fetchImplementation
            ? { fetchImplementation: options.fetchImplementation }
            : {}),
        })
      : (options.fetchImplementation ?? fetch);
  const route: ProviderRoute = {
    endpoint: endpoint.toString(),
    id: endpointProfile.id,
    kind: endpointProfile.kind === "approved_provider" ? "direct" : "generic",
  };

  return {
    route,
    async *stream(request, credentials, streamOptions) {
      const effectiveLimits = effectiveInvocationLimits(limits, streamOptions);
      validateBoundedPolicyRequest(
        policy,
        request,
        credentials,
        effectiveLimits,
      );
      const requestThinkingStallTimeoutMs =
        resolveRequestThinkingStallTimeoutMs({
          configuredTimeoutMs: configuredThinkingStallTimeoutMs,
          invocationTimeoutMs: streamOptions?.thinkingStallTimeoutMs,
          reasoningEffort: request.reasoningEffort,
        });

      const isOllamaRoute = isOllamaOpenAiCompatibleRoute(
        endpoint,
        endpointProfile.id,
      );
      const idleTimeoutMs = isOllamaRoute
        ? effectiveLimits.timeoutMs
        : Math.min(configuredCloudIdleTimeoutMs, effectiveLimits.timeoutMs);
      const useIdleTimer =
        isOllamaRoute || idleTimeoutMs < effectiveLimits.timeoutMs;
      const controller = new AbortController();
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let outerTimer: ReturnType<typeof setTimeout> | undefined;
      const clearIdleTimeout = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const resetIdleTimeout = () => {
        if (!useIdleTimer) return;
        clearIdleTimeout();
        if (controller.signal.aborted) return;
        idleTimer = setTimeout(
          () => controller.abort(new Error("Provider request timed out.")),
          idleTimeoutMs,
        );
      };
      const cancel = () =>
        controller.abort(
          streamOptions?.signal?.reason ??
            new Error("Provider stream was cancelled."),
        );
      streamOptions?.signal?.addEventListener("abort", cancel, { once: true });
      if (streamOptions?.signal?.aborted) cancel();
      if (!controller.signal.aborted) {
        if (isOllamaRoute) {
          const outerMaxMs = Math.max(
            effectiveLimits.timeoutMs * 6,
            30 * 60_000,
            streamOptions?.maxWallClockMs ?? 0,
          );
          outerTimer = setTimeout(
            () => controller.abort(new Error("Provider request timed out.")),
            outerMaxMs,
          );
          resetIdleTimeout();
        } else {
          outerTimer = setTimeout(
            () => controller.abort(new Error("Provider request timed out.")),
            effectiveLimits.timeoutMs,
          );
          resetIdleTimeout();
        }
      }

      try {
        const codec = createWireToolNameCodec(request.tools, request.messages);
        const outboundMaxTokens = outboundCompletionTokenLimit(
          endpoint,
          endpointProfile.id,
          request.model,
          effectiveLimits.maxCompletionTokens,
        );
        const tokenLimitExtension: Record<string, unknown> =
          usesMaxCompletionTokens(request.model)
            ? { max_completion_tokens: outboundMaxTokens }
            : { max_tokens: outboundMaxTokens };
        const extensions = {
          ...openRouterReasoning(endpointProfile.id, request),
          ...deepSeekReasoning(endpoint, endpointProfile.id, request),
          ...openRouterDataPolicy(endpointProfile.id, request),
          ...tokenLimitExtension,
        };
        const isQwen3OllamaThinkingEnabled =
          isOllamaRoute &&
          isOllamaQwen3ThinkingModel(request.model) &&
          !shouldDisableQwen3OllamaThinking(
            request,
            endpoint,
            endpointProfile.id,
          );
        let startedEmitted = false;

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const forceDisableThinking = attempt > 0;
          const canRetryThinkingStall =
            attempt === 0 &&
            isQwen3OllamaThinkingEnabled &&
            requestThinkingStallTimeoutMs > 0;
          const attemptController = new AbortController();
          const forwardRunAbort = () =>
            attemptController.abort(
              controller.signal.reason ??
                new Error("Provider stream was cancelled."),
            );
          controller.signal.addEventListener("abort", forwardRunAbort, {
            once: true,
          });
          if (controller.signal.aborted) forwardRunAbort();
          const thinkingStallGuard = createThinkingStallGuard({
            abortAttempt: (reason) => attemptController.abort(reason),
            enabled: canRetryThinkingStall,
            isParentAborted: () => controller.signal.aborted,
            timeoutMs: requestThinkingStallTimeoutMs,
          });

          try {
            resetIdleTimeout();
            const response = await awaitProviderAbort(
              fetchImplementation(endpoint, {
                body: JSON.stringify(
                  providerRequestBody(
                    request,
                    extensions,
                    endpoint,
                    endpointProfile.id,
                    codec,
                    { forceDisableThinking },
                  ),
                ),
                headers: {
                  ...(options.extraHeaders?.() ?? {}),
                  Authorization: "Bearer " + credentials.apiKey,
                  "Content-Type": "application/json",
                },
                method: "POST",
                redirect: "error",
                signal: attemptController.signal,
              }),
              attemptController.signal,
            );
            resetIdleTimeout();
            if (!response.ok) {
              throw await createProviderHttpError(
                response,
                attemptController.signal,
              );
            }
            if (!response.body) {
              throw new Error("Provider returned an empty streaming response.");
            }
            await assertNotJsonErrorResponse(
              response,
              effectiveLimits.maxEventBytes,
              attemptController.signal,
            );
            resetIdleTimeout();

            if (!startedEmitted) {
              const providerStarted = {
                requestId: request.id,
                type: "response.started" as const,
              };
              assertModelProviderEventV2(providerStarted);
              const started = {
                model: request.model,
                occurredAt: new Date().toISOString(),
                provider: route.id,
                requestId: request.id,
                type: "response.started" as const,
              };
              assertModelEvent(started);
              startedEmitted = true;
              yield started;
            }

            const accumulator = new OpenAiToolCallAccumulator(request, codec, {
              allowMissingToolCallId: isOllamaRoute,
            });
            const strictToolProtocol = request.tools !== undefined;
            let chunks = 0;
            let sawDone = false;
            let providerReportedCostUsd: number | undefined;
            let usage: ModelUsage = {
              completionTokens: 0,
              promptTokens: 0,
              totalTokens: 0,
            };
            for await (const frame of readSseEvents(
              response.body,
              effectiveLimits,
              attemptController.signal,
            )) {
              resetIdleTimeout();
              if (isErrorSseFrame(frame.event)) {
                throw providerStreamFrameError(frame.data);
              }
              const payload = frame.data;
              chunks += 1;
              if (chunks > effectiveLimits.maxChunks) {
                throw new Error("Provider stream exceeds approved limits.");
              }
              if (isKeepaliveSseFrame(frame.event, payload)) continue;
              if (payload === "[DONE]") {
                thinkingStallGuard.clear();
                if (!strictToolProtocol) {
                  sawDone = true;
                  break;
                }
                if (sawDone) {
                  if (accumulator.finishReason !== "unknown") continue;
                  throw new Error(
                    "Provider emitted multiple stream terminal markers.",
                  );
                }
                sawDone = true;
                continue;
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(payload) as unknown;
              } catch {
                if (strictToolProtocol && sawDone) {
                  throw new Error(
                    "Provider emitted output after a stream terminal marker.",
                  );
                }
                throw new Error("Provider emitted an invalid streaming event.");
              }
              assertNoProviderStreamError(parsed);
              if (!isOpenAiChunk(parsed, strictToolProtocol)) {
                if (strictToolProtocol && sawDone) {
                  throw new Error(
                    "Provider emitted output after a stream terminal marker.",
                  );
                }
                throw new Error("Provider emitted an invalid streaming event.");
              }
              const chunk = parsed;
              if (strictToolProtocol && sawDone) {
                if (chunkHasPostDoneOutput(chunk)) {
                  throw new Error(
                    "Provider emitted output after a stream terminal marker.",
                  );
                }
                if (chunk.usage) {
                  usage = mergeUsage(usage, chunk.usage);
                  if (!isOllamaRoute) {
                    const reported = extractProviderReportedCostUsd(
                      chunk.usage,
                    );
                    if (reported !== undefined)
                      providerReportedCostUsd = reported;
                  }
                }
                if (
                  usage.completionTokens > effectiveLimits.maxCompletionTokens
                ) {
                  throw new Error(
                    "Provider completion exceeds approved token limit.",
                  );
                }
                continue;
              }
              const observed = accumulator.observe(chunk);
              const hasAnswerOrTool =
                observed.text !== undefined ||
                observed.events.some(
                  (event) => event.type !== "thinking_delta",
                ) ||
                hasMeaningfulToolCallDeltas(
                  chunk.choices?.[0]?.delta?.tool_calls,
                );
              if (hasAnswerOrTool) {
                thinkingStallGuard.markOutput();
              } else if (
                observed.events.some((event) => event.type === "thinking_delta")
              ) {
                if (thinkingStallGuard.noteThinking()) {
                  throw new OllamaThinkingStallError();
                }
              }
              if (accumulator.finishReason !== "unknown") {
                thinkingStallGuard.clear();
              }
              for (const event of observed.events) yield event;
              if (observed.text) {
                const providerDelta = {
                  delta: observed.text.value,
                  index: observed.text.index,
                  requestId: request.id,
                  type: "response.delta" as const,
                };
                assertModelProviderEventV2(providerDelta);
                const delta = {
                  delta: {
                    text: observed.text.value,
                    type: "text" as const,
                  },
                  index: observed.text.index,
                  requestId: request.id,
                  type: "response.delta" as const,
                };
                assertModelEvent(delta);
                yield delta;
              }
              if (chunk.usage) {
                usage = mergeUsage(usage, chunk.usage);
                if (!isOllamaRoute) {
                  const reported = extractProviderReportedCostUsd(chunk.usage);
                  if (reported !== undefined)
                    providerReportedCostUsd = reported;
                }
              }
              if (
                usage.completionTokens > effectiveLimits.maxCompletionTokens
              ) {
                throw new Error(
                  "Provider completion exceeds approved token limit.",
                );
              }
            }
            thinkingStallGuard.clear();
            clearIdleTimeout();

            if (sawDone && accumulator.finishReason === "unknown") {
              accumulator.inferToolCallFinishOnDone();
            }
            if (
              accumulator.finishReason === "unknown" &&
              (strictToolProtocol || !sawDone)
            ) {
              throw new Error(
                "Provider stream ended without a terminal event.",
              );
            }
            const final = accumulator.finalize();
            for (const deferred of final.deferredEvents) yield deferred;
            usage = toolUsageFloor(usage, final.argumentTokens);
            if (
              usage.completionTokens > effectiveLimits.maxCompletionTokens ||
              completionFloor(final.content, final.argumentTokens) >
                effectiveLimits.maxCompletionTokens
            ) {
              throw new Error(
                "Provider completion exceeds approved token limit.",
              );
            }
            for (const toolCall of final.toolCalls) {
              yield toolCallCompletedEvent(
                request.id,
                toolCall.index,
                toolCall.toolCall,
              );
            }
            const providerCompleted = {
              completionTokens: Math.max(1, usage.completionTokens),
              requestId: request.id,
              type: "response.completed" as const,
            };
            assertModelProviderEventV2(providerCompleted);
            const completed = {
              content: final.content,
              finishReason: final.finishReason,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: route.id,
              requestId: request.id,
              type: "response.completed" as const,
              usage,
            };
            assertModelEvent(completed);
            if (providerReportedCostUsd !== undefined) {
              attachProviderReportedCostUsd(completed, providerReportedCostUsd);
            }
            yield completed;
            break;
          } catch (error) {
            if (
              canRetryThinkingStall &&
              (error instanceof OllamaThinkingStallError ||
                thinkingStallGuard.isStalled()) &&
              !thinkingStallGuard.hasOutput() &&
              !controller.signal.aborted
            ) {
              continue;
            }
            throw error;
          } finally {
            thinkingStallGuard.clear();
            controller.signal.removeEventListener("abort", forwardRunAbort);
            attemptController.abort();
          }
        }
      } finally {
        clearIdleTimeout();
        if (outerTimer !== undefined) clearTimeout(outerTimer);
        streamOptions?.signal?.removeEventListener("abort", cancel);
        controller.abort();
      }
    },
  };
}

/**
 * Creates the production dispatch path. Callers must provide a reviewed,
 * immutable endpoint profile; generic compatible hosts are never selected from
 * renderer or model output. Native Anthropic and Gemini endpoints automatically
 * dispatch through their native protocol adapters.
 */
export function createBoundedProviderAdapter(
  options: OpenAiCompatibleBoundedAdapterOptions,
): ProviderAdapter {
  assertModelExecutionPolicyV2(options.policy);
  const endpoint = ensureEndpoint(options.policy.endpointProfile.endpoint);
  if (endpoint.toString() === DIRECT_ANTHROPIC_MESSAGES_ENDPOINT) {
    return createDirectAnthropicAdapter(options);
  }
  if (
    endpoint.origin === GEMINI_ENDPOINT_ORIGIN &&
    endpoint.pathname.startsWith("/v1beta")
  ) {
    return createDirectGeminiAdapter(options);
  }
  return createBoundedProviderAdapterInternal(options);
}

/**
 * Creates a bounded direct adapter for the fixed DeepSeek chat completions
 * endpoint, preserving streamed reasoning alongside tool calls.
 */
export function createDirectDeepSeekAdapter(
  options: OpenAiCompatibleBoundedAdapterOptions,
): ProviderAdapter {
  assertModelExecutionPolicyV2(options.policy);
  const endpoint = ensureEndpoint(options.policy.endpointProfile.endpoint);
  if (endpoint.toString() !== DIRECT_DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT) {
    throw new TypeError(
      "Direct DeepSeek adapter requires its fixed HTTPS endpoint.",
    );
  }
  return createBoundedProviderAdapterInternal(options);
}

export function createOpenRouterAdapter(
  fetchImplementation: FetchImplementation = fetch,
): ProviderAdapter {
  return createAdapter(
    {
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      id: "openrouter",
      kind: "openrouter",
    },
    fetchImplementation,
  );
}

export function createDirectOpenAiAdapter(
  fetchImplementation: FetchImplementation = fetch,
): ProviderAdapter {
  return createAdapter(
    {
      endpoint: "https://api.openai.com/v1/chat/completions",
      id: "openai",
      kind: "direct",
    },
    fetchImplementation,
  );
}

export function createGenericOpenAiCompatibleAdapter(
  route: Omit<ProviderRoute, "kind">,
  fetchImplementation: FetchImplementation = fetch,
  options?: { readonly thinkingStallTimeoutMs?: number },
): ProviderAdapter {
  return createAdapter(
    { ...route, kind: "generic" },
    fetchImplementation,
    options,
  );
}
