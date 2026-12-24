import {
  MODEL_TOOL_PROTOCOL_LIMITS,
  assertModelEvent,
  assertModelExecutionPolicyV2,
  assertModelProviderEventV2,
  assertModelToolCallContentBlock,
  type CanonicalMessage,
  type ImageContentBlock,
  type ModelAssistantContentBlock,
  type ModelFinishReason,
  type ModelRequest,
  type ModelToolCallContentBlock,
  type ModelToolDefinition,
  type ModelUsage,
  type ThinkingContentBlock,
} from "@teyrin/contracts";

import {
  awaitProviderAbort,
  canonicalToolCallId,
  completionFloor,
  createWireToolNameCodec,
  effectiveInvocationLimits,
  ensureEndpoint,
  estimateTextTokens,
  isNonNegativeSafeInt,
  normaliseToolArgumentsForLoop,
  parseDataUrl,
  readSseEvents,
  toolCallCompletedEvent,
  toolUsageFloor,
  validateBoundedPolicyRequest,
  type BoundedProviderAdapterOptions,
  type ProviderAdapter,
  type ProviderRoute,
  type WireToolNameCodec,
} from "./adapter-shared.js";
import {
  createProviderHttpError,
  summariseProviderStreamError,
} from "./redaction.js";

const DIRECT_ANTHROPIC_MESSAGES_ENDPOINT =
  "https://api.anthropic.com/v1/messages";
const ANTHROPIC_API_VERSION = "2023-06-01";
const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;

interface AnthropicUsage {
  readonly cache_creation_input_tokens?: number;
  readonly cache_read_input_tokens?: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
}

interface AnthropicSsePayload {
  readonly content_block?: {
    readonly data?: string;
    readonly id?: string;
    readonly input?: Record<string, unknown>;
    readonly name?: string;
    readonly signature?: string;
    readonly text?: string;
    readonly thinking?: string;
    readonly type?: string;
  };
  readonly delta?: {
    readonly partial_json?: string;
    readonly signature?: string;
    readonly stop_reason?: string | null;
    readonly text?: string;
    readonly thinking?: string;
    readonly type?: string;
  };
  readonly error?: {
    readonly message?: string;
    readonly type?: string;
  };
  readonly index?: number;
  readonly message?: {
    readonly usage?: AnthropicUsage;
  };
  readonly type?: string;
  readonly usage?: AnthropicUsage;
}

interface AnthropicMessageParam {
  readonly content: Record<string, unknown>[];
  readonly role: "assistant" | "user";
}

function anthropicImageBlock(
  image: ImageContentBlock,
): Record<string, unknown> {
  const parsed = parseDataUrl(image.url);
  if (parsed) {
    return {
      source: {
        data: parsed.data,
        media_type: parsed.mediaType,
        type: "base64",
      },
      type: "image",
    };
  }
  return {
    source: {
      type: "url",
      url: image.url,
    },
    type: "image",
  };
}

function appendAnthropicMessage(
  target: AnthropicMessageParam[],
  role: "assistant" | "user",
  blocks: readonly Record<string, unknown>[],
): void {
  if (blocks.length === 0) return;
  const previous = target.at(-1);
  if (previous && previous.role === role) {
    previous.content.push(...blocks);
    return;
  }
  target.push({ content: [...blocks], role });
}

function parseToolCallInput(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback below for any unparseable historical payload.
  }
  return {};
}

function serializeAnthropicMessages(
  messages: readonly CanonicalMessage[],
  cacheEnabled: boolean,
  codec: WireToolNameCodec,
): {
  readonly messages: readonly AnthropicMessageParam[];
  readonly system?: readonly Record<string, unknown>[];
} {
  const systemParts: string[] = [];
  const anthropicMessages: AnthropicMessageParam[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      for (const block of message.content) {
        if (block.type === "text") systemParts.push(block.text);
      }
      continue;
    }

    if (message.role === "user") {
      const blocks: Record<string, unknown>[] = [];
      for (const block of message.content) {
        if (block.type === "text") {
          blocks.push({ text: block.text, type: "text" });
        } else if (block.type === "image") {
          blocks.push(anthropicImageBlock(block));
        }
      }
      appendAnthropicMessage(anthropicMessages, "user", blocks);
      continue;
    }

    if (message.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      for (const block of message.content) {
        if (block.type === "thinking") {
          if (block.redacted === true) {
            const redactedData = block.signature || block.thinking;
            if (redactedData.length > 0) {
              blocks.push({
                data: redactedData,
                type: "redacted_thinking",
              });
            }
          } else if (
            typeof block.signature === "string" &&
            block.signature.length > 0
          ) {
            blocks.push({
              signature: block.signature,
              thinking: block.thinking,
              type: "thinking",
            });
          }
        } else if (block.type === "text") {
          blocks.push({ text: block.text, type: "text" });
        } else if (block.type === "tool_call") {
          blocks.push({
            id: block.id,
            input: parseToolCallInput(block.argumentsJson),
            name: codec.encode(block.name),
            type: "tool_use",
          });
        }
      }
      appendAnthropicMessage(anthropicMessages, "assistant", blocks);
      continue;
    }

    // Tool result messages are carried inside user turns in Anthropic Messages API.
    const result = message.content[0];
    if (!result || result.type !== "tool_result") {
      throw new TypeError("Canonical tool result is invalid.");
    }
    const content: Record<string, unknown>[] | string =
      result.images && result.images.length > 0
        ? [
            ...(result.content.length > 0
              ? [{ text: result.content, type: "text" }]
              : []),
            ...result.images.map((image) => anthropicImageBlock(image)),
          ]
        : result.content;
    appendAnthropicMessage(anthropicMessages, "user", [
      {
        content,
        ...(result.status === "error" ? { is_error: true } : {}),
        tool_use_id: result.toolCallId,
        type: "tool_result",
      },
    ]);
  }

  // Mark the stable history prefix boundary (last block of the message prior
  // to the latest turn) when prompt caching is enabled.
  if (cacheEnabled && anthropicMessages.length >= 2) {
    const boundary = anthropicMessages[anthropicMessages.length - 2];
    const lastBlock = boundary?.content.at(-1);
    if (
      lastBlock &&
      lastBlock.type !== "thinking" &&
      lastBlock.type !== "redacted_thinking"
    ) {
      lastBlock.cache_control = EPHEMERAL_CACHE_CONTROL;
    }
  }

  const systemText = systemParts.join("\n\n");
  const system = systemText
    ? [
        {
          ...(cacheEnabled ? { cache_control: EPHEMERAL_CACHE_CONTROL } : {}),
          text: systemText,
          type: "text",
        },
      ]
    : undefined;

  return {
    messages: anthropicMessages,
    ...(system ? { system } : {}),
  };
}

function serializeAnthropicTools(
  request: ModelRequest,
  cacheEnabled: boolean,
  codec: WireToolNameCodec,
): Record<string, unknown> {
  if (!request.tools || request.tools.length === 0) return {};
  const tools: Record<string, unknown>[] = request.tools.map((tool) => ({
    description: tool.description,
    input_schema: tool.inputSchema,
    name: codec.encode(tool.name),
  }));
  if (cacheEnabled && tools.length > 0) {
    tools[tools.length - 1]!.cache_control = EPHEMERAL_CACHE_CONTROL;
  }

  const disableParallel = request.parallelToolCalls === false;
  const choice = request.toolChoice;
  let tool_choice: Record<string, unknown>;
  if (choice === "none") {
    tool_choice = { type: "none" };
  } else if (choice === "required") {
    tool_choice = {
      ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      type: "any",
    };
  } else if (typeof choice === "object" && choice !== null) {
    tool_choice = {
      ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      name: codec.encode(choice.name),
      type: "tool",
    };
  } else {
    tool_choice = {
      ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
      type: "auto",
    };
  }

  return { tool_choice, tools };
}

function normaliseAnthropicFinishReason(
  reason: string | null | undefined,
): ModelFinishReason {
  if (reason === "end_turn" || reason === "stop_sequence") return "stop";
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tool_call";
  return "unknown";
}

interface AnthropicActiveBlock {
  argumentsJson: string;
  readonly canonicalCallId?: string;
  readonly index: number;
  readonly kind: "redacted_thinking" | "text" | "thinking" | "tool_use";
  readonly name?: string;
  readonly providerId?: string;
  signature: string;
  text: string;
  thinking: string;
  readonly toolIndex?: number;
}

/**
 * Creates a bounded direct adapter for the native Anthropic Messages API
 * (`POST https://api.anthropic.com/v1/messages`).
 */
export function createDirectAnthropicAdapter(
  options: BoundedProviderAdapterOptions,
): ProviderAdapter {
  const policy = options.policy;
  assertModelExecutionPolicyV2(policy);
  const { endpointProfile, limits } = policy;
  const endpoint = ensureEndpoint(endpointProfile.endpoint);
  if (endpoint.toString() !== DIRECT_ANTHROPIC_MESSAGES_ENDPOINT) {
    throw new TypeError(
      "Direct Anthropic adapter requires its fixed HTTPS endpoint.",
    );
  }
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const route: ProviderRoute = {
    endpoint: endpoint.toString(),
    id: endpointProfile.id,
    kind: "direct",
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

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("Provider request timed out.")),
        effectiveLimits.timeoutMs,
      );
      const cancel = () =>
        controller.abort(
          streamOptions?.signal?.reason ??
            new Error("Provider stream was cancelled."),
        );
      streamOptions?.signal?.addEventListener("abort", cancel, { once: true });
      if (streamOptions?.signal?.aborted) cancel();

      try {
        const codec = createWireToolNameCodec(request.tools, request.messages);
        const cacheEnabled = request.promptCache?.enabled === true;
        const { messages, system } = serializeAnthropicMessages(
          request.messages,
          cacheEnabled,
          codec,
        );
        const body: Record<string, unknown> = {
          max_tokens: effectiveLimits.maxCompletionTokens,
          messages,
          model: request.model,
          stream: true,
          ...(system ? { system } : {}),
          ...serializeAnthropicTools(request, cacheEnabled, codec),
        };

        const response = await awaitProviderAbort(
          fetchImplementation(endpoint, {
            body: JSON.stringify(body),
            headers: {
              "anthropic-version": ANTHROPIC_API_VERSION,
              "content-type": "application/json",
              "x-api-key": credentials.apiKey,
            },
            method: "POST",
            redirect: "error",
            signal: controller.signal,
          }),
          controller.signal,
        );
        if (!response.ok) {
          throw await createProviderHttpError(response, controller.signal);
        }
        if (!response.body) {
          throw new Error("Provider returned an empty streaming response.");
        }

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
        yield started;

        const definitions:
          ReadonlyMap<string, ModelToolDefinition> | undefined = request.tools
          ? new Map(request.tools.map((tool) => [tool.name, tool]))
          : undefined;
        const blocks = new Map<number, AnthropicActiveBlock>();
        const completedBlocks: AnthropicActiveBlock[] = [];
        const seenProviderToolIds = new Set<string>();
        let chunks = 0;
        let textDeltaIndex = 0;
        let thinkingDeltaIndex = 0;
        let toolCount = 0;
        let totalArgumentBytes = 0;
        let finishReason: ModelFinishReason = "unknown";
        let sawStop = false;

        let inputTokens = 0;
        let cacheReadTokens: number | undefined;
        let cacheCreationTokens: number | undefined;
        let outputTokens = 0;

        for await (const frame of readSseEvents(
          response.body,
          effectiveLimits,
          controller.signal,
        )) {
          chunks += 1;
          if (chunks > effectiveLimits.maxChunks) {
            throw new Error("Provider stream exceeds approved limits.");
          }
          if (!frame.data) continue;
          let payload: AnthropicSsePayload;
          try {
            payload = JSON.parse(frame.data) as AnthropicSsePayload;
          } catch {
            throw new Error("Provider emitted an invalid streaming event.");
          }
          if (
            !payload ||
            typeof payload !== "object" ||
            Array.isArray(payload)
          ) {
            throw new Error("Provider emitted an invalid streaming event.");
          }

          const eventType = payload.type ?? frame.event;
          if (eventType === "ping") continue;
          if (eventType === "error" || payload.error !== undefined) {
            const summary = summariseProviderStreamError(payload);
            throw new Error(
              summary
                ? `Provider emitted an in-stream error. (${summary})`
                : "Provider emitted an in-stream error.",
            );
          }

          if (eventType === "message_start") {
            const msgUsage = payload.message?.usage;
            if (msgUsage) {
              if (isNonNegativeSafeInt(msgUsage.input_tokens)) {
                inputTokens = msgUsage.input_tokens;
              }
              if (isNonNegativeSafeInt(msgUsage.cache_read_input_tokens)) {
                cacheReadTokens = msgUsage.cache_read_input_tokens;
              }
              if (isNonNegativeSafeInt(msgUsage.cache_creation_input_tokens)) {
                cacheCreationTokens = msgUsage.cache_creation_input_tokens;
              }
              if (isNonNegativeSafeInt(msgUsage.output_tokens)) {
                outputTokens = msgUsage.output_tokens;
              }
            }
            continue;
          }

          if (eventType === "content_block_start") {
            const blockIndex = payload.index;
            const cb = payload.content_block;
            if (
              !isNonNegativeSafeInt(blockIndex) ||
              !cb ||
              typeof cb !== "object"
            ) {
              throw new Error("Provider emitted an invalid streaming event.");
            }
            if (cb.type === "text") {
              const initialText = typeof cb.text === "string" ? cb.text : "";
              blocks.set(blockIndex, {
                argumentsJson: "",
                index: blockIndex,
                kind: "text",
                signature: "",
                text: initialText,
                thinking: "",
              });
              if (initialText.length > 0) {
                const providerDelta = {
                  delta: initialText,
                  index: textDeltaIndex,
                  requestId: request.id,
                  type: "response.delta" as const,
                };
                assertModelProviderEventV2(providerDelta);
                const delta = {
                  delta: { text: initialText, type: "text" as const },
                  index: textDeltaIndex,
                  requestId: request.id,
                  type: "response.delta" as const,
                };
                textDeltaIndex += 1;
                assertModelEvent(delta);
                yield delta;
              }
              continue;
            }
            if (cb.type === "thinking") {
              const initialThinking =
                typeof cb.thinking === "string" ? cb.thinking : "";
              const initialSignature =
                typeof cb.signature === "string" ? cb.signature : "";
              blocks.set(blockIndex, {
                argumentsJson: "",
                index: blockIndex,
                kind: "thinking",
                signature: initialSignature,
                text: "",
                thinking: initialThinking,
              });
              if (initialThinking.length > 0 || initialSignature.length > 0) {
                const delta = {
                  delta: initialThinking,
                  index: thinkingDeltaIndex,
                  requestId: request.id,
                  ...(initialSignature ? { signature: initialSignature } : {}),
                  type: "thinking_delta" as const,
                };
                thinkingDeltaIndex += 1;
                assertModelEvent(delta);
                yield delta;
              }
              continue;
            }
            if (cb.type === "redacted_thinking") {
              const data = typeof cb.data === "string" ? cb.data : "";
              blocks.set(blockIndex, {
                argumentsJson: "",
                index: blockIndex,
                kind: "redacted_thinking",
                signature: data,
                text: "",
                thinking: "",
              });
              continue;
            }
            if (cb.type === "tool_use") {
              if (!definitions) {
                throw new Error(
                  "Provider emitted a tool call without an offered manifest.",
                );
              }
              if (toolCount >= MODEL_TOOL_PROTOCOL_LIMITS.maxCalls) {
                throw new Error("Provider emitted too many tool calls.");
              }
              const providerId = cb.id;
              const rawName = cb.name;
              const name =
                typeof rawName === "string" ? codec.decode(rawName) : undefined;
              if (
                typeof providerId !== "string" ||
                providerId.length === 0 ||
                !name ||
                !definitions.has(name)
              ) {
                throw new Error("Provider requested an unavailable tool.");
              }
              if (seenProviderToolIds.has(providerId)) {
                throw new Error("Provider emitted a duplicate tool-call ID.");
              }
              if (request.toolChoice === "none") {
                throw new Error(
                  "Provider emitted a tool call when tool choice is none.",
                );
              }
              if (
                typeof request.toolChoice === "object" &&
                request.toolChoice.name !== name
              ) {
                throw new Error(
                  "Provider emitted a tool call outside the selected tool.",
                );
              }
              if (request.parallelToolCalls === false && toolCount > 0) {
                throw new Error(
                  "Provider emitted parallel tool calls when disabled.",
                );
              }
              seenProviderToolIds.add(providerId);
              const toolIndex = toolCount;
              toolCount += 1;
              const canonicalId = canonicalToolCallId(request.id, toolIndex);
              const initialInput =
                cb.input &&
                typeof cb.input === "object" &&
                !Array.isArray(cb.input) &&
                Object.keys(cb.input).length > 0
                  ? JSON.stringify(cb.input)
                  : "";
              blocks.set(blockIndex, {
                argumentsJson: initialInput,
                canonicalCallId: canonicalId,
                index: blockIndex,
                kind: "tool_use",
                name,
                providerId,
                signature: "",
                text: "",
                thinking: "",
                toolIndex,
              });
              const toolStarted = {
                index: toolIndex,
                name,
                requestId: request.id,
                toolCallId: canonicalId,
                type: "response.tool_call.started" as const,
              };
              assertModelEvent(toolStarted);
              yield toolStarted;
              if (initialInput.length > 0) {
                const bytes = Buffer.byteLength(initialInput, "utf8");
                totalArgumentBytes += bytes;
                if (
                  bytes > MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall ||
                  totalArgumentBytes >
                    MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesTotal
                ) {
                  throw new Error(
                    "Provider tool-call arguments exceed approved limits.",
                  );
                }
                const argDelta = {
                  delta: initialInput,
                  index: toolIndex,
                  requestId: request.id,
                  toolCallId: canonicalId,
                  type: "response.tool_call.arguments.delta" as const,
                };
                assertModelEvent(argDelta);
                yield argDelta;
              }
              continue;
            }
            continue;
          }

          if (eventType === "content_block_delta") {
            const blockIndex = payload.index;
            const deltaPayload = payload.delta;
            if (
              !isNonNegativeSafeInt(blockIndex) ||
              !deltaPayload ||
              typeof deltaPayload !== "object"
            ) {
              throw new Error("Provider emitted an invalid streaming event.");
            }
            const active = blocks.get(blockIndex);
            if (!active) continue;

            if (
              deltaPayload.type === "text_delta" &&
              typeof deltaPayload.text === "string" &&
              deltaPayload.text.length > 0
            ) {
              active.text += deltaPayload.text;
              const providerDelta = {
                delta: deltaPayload.text,
                index: textDeltaIndex,
                requestId: request.id,
                type: "response.delta" as const,
              };
              assertModelProviderEventV2(providerDelta);
              const delta = {
                delta: { text: deltaPayload.text, type: "text" as const },
                index: textDeltaIndex,
                requestId: request.id,
                type: "response.delta" as const,
              };
              textDeltaIndex += 1;
              assertModelEvent(delta);
              yield delta;
              continue;
            }

            if (
              deltaPayload.type === "thinking_delta" &&
              typeof deltaPayload.thinking === "string" &&
              deltaPayload.thinking.length > 0
            ) {
              active.thinking += deltaPayload.thinking;
              const delta = {
                delta: deltaPayload.thinking,
                index: thinkingDeltaIndex,
                requestId: request.id,
                type: "thinking_delta" as const,
              };
              thinkingDeltaIndex += 1;
              assertModelEvent(delta);
              yield delta;
              continue;
            }

            if (
              deltaPayload.type === "signature_delta" &&
              typeof deltaPayload.signature === "string" &&
              deltaPayload.signature.length > 0
            ) {
              active.signature += deltaPayload.signature;
              const delta = {
                delta: "",
                index: thinkingDeltaIndex,
                requestId: request.id,
                signature: deltaPayload.signature,
                type: "thinking_delta" as const,
              };
              thinkingDeltaIndex += 1;
              assertModelEvent(delta);
              yield delta;
              continue;
            }

            if (
              deltaPayload.type === "input_json_delta" &&
              typeof deltaPayload.partial_json === "string" &&
              active.kind === "tool_use"
            ) {
              const part = deltaPayload.partial_json;
              if (part.length === 0) continue;
              const bytes = Buffer.byteLength(part, "utf8");
              if (
                Buffer.byteLength(active.argumentsJson, "utf8") + bytes >
                  MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall ||
                totalArgumentBytes + bytes >
                  MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesTotal
              ) {
                throw new Error(
                  "Provider tool-call arguments exceed approved limits.",
                );
              }
              active.argumentsJson += part;
              totalArgumentBytes += bytes;
              const argDelta = {
                delta: part,
                index: active.toolIndex!,
                requestId: request.id,
                toolCallId: active.canonicalCallId!,
                type: "response.tool_call.arguments.delta" as const,
              };
              assertModelEvent(argDelta);
              yield argDelta;
              continue;
            }
            continue;
          }

          if (eventType === "content_block_stop") {
            const blockIndex = payload.index;
            if (!isNonNegativeSafeInt(blockIndex)) continue;
            const active = blocks.get(blockIndex);
            if (active) {
              completedBlocks.push(active);
              blocks.delete(blockIndex);
            }
            continue;
          }

          if (eventType === "message_delta") {
            if (
              payload.delta?.stop_reason !== undefined &&
              payload.delta.stop_reason !== null
            ) {
              finishReason = normaliseAnthropicFinishReason(
                payload.delta.stop_reason,
              );
            }
            if (
              payload.usage &&
              isNonNegativeSafeInt(payload.usage.output_tokens)
            ) {
              outputTokens = payload.usage.output_tokens;
              if (outputTokens > effectiveLimits.maxCompletionTokens) {
                throw new Error(
                  "Provider completion exceeds approved token limit.",
                );
              }
            }
            continue;
          }

          if (eventType === "message_stop") {
            sawStop = true;
            break;
          }
        }

        // Flush any blocks that did not receive a content_block_stop.
        for (const remaining of [...blocks.values()].sort(
          (left, right) => left.index - right.index,
        )) {
          completedBlocks.push(remaining);
        }

        if (!sawStop && finishReason === "unknown") {
          throw new Error("Provider stream ended without a terminal event.");
        }

        completedBlocks.sort((left, right) => left.index - right.index);

        const content: ModelAssistantContentBlock[] = [];
        const completedToolCalls: {
          readonly index: number;
          readonly toolCall: ModelToolCallContentBlock;
        }[] = [];
        let argumentTokens = 0;

        for (const block of completedBlocks) {
          if (block.kind === "thinking") {
            if (block.thinking.length > 0 || block.signature.length > 0) {
              const thinkingBlock: ThinkingContentBlock = {
                ...(block.signature ? { signature: block.signature } : {}),
                thinking: block.thinking,
                type: "thinking",
              };
              content.push(thinkingBlock);
            }
          } else if (block.kind === "redacted_thinking") {
            content.push({
              redacted: true,
              ...(block.signature ? { signature: block.signature } : {}),
              thinking: "",
              type: "thinking",
            });
          } else if (block.kind === "text") {
            if (block.text.length > 0) {
              content.push({ text: block.text, type: "text" });
            }
          } else if (block.kind === "tool_use") {
            const safeArgumentsJson = normaliseToolArgumentsForLoop(
              block.argumentsJson,
            );
            const toolCall: ModelToolCallContentBlock = {
              argumentsJson: safeArgumentsJson,
              id: block.canonicalCallId!,
              name: block.name!,
              type: "tool_call",
            };
            assertModelToolCallContentBlock(toolCall);
            argumentTokens += estimateTextTokens(safeArgumentsJson);
            content.push(toolCall);
            completedToolCalls.push({ index: block.toolIndex!, toolCall });
          }
        }

        if (
          (request.toolChoice === "required" ||
            typeof request.toolChoice === "object") &&
          completedToolCalls.length === 0
        ) {
          throw new Error("Provider did not satisfy the required tool choice.");
        }
        if (completedToolCalls.length > 0 && finishReason !== "tool_call") {
          finishReason = "tool_call";
        }
        if (completedToolCalls.length === 0 && finishReason === "tool_call") {
          throw new Error("Provider declared tool calls without a call.");
        }

        // Anthropic's input_tokens excludes cached tokens; report total prompt
        // tokens consistently with OpenAI and Gemini so cost accounting applies
        // the cache discount cleanly once.
        const totalPromptTokens =
          inputTokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
        let usage: ModelUsage = {
          ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          completionTokens: outputTokens,
          promptTokens: totalPromptTokens,
          totalTokens: totalPromptTokens + outputTokens,
        };
        usage = toolUsageFloor(usage, argumentTokens);
        if (
          usage.completionTokens > effectiveLimits.maxCompletionTokens ||
          completionFloor(content, argumentTokens) >
            effectiveLimits.maxCompletionTokens
        ) {
          throw new Error("Provider completion exceeds approved token limit.");
        }

        for (const item of completedToolCalls) {
          yield toolCallCompletedEvent(request.id, item.index, item.toolCall);
        }

        const providerCompleted = {
          completionTokens: Math.max(1, usage.completionTokens),
          requestId: request.id,
          type: "response.completed" as const,
        };
        assertModelProviderEventV2(providerCompleted);
        const completed = {
          content,
          finishReason,
          model: request.model,
          occurredAt: new Date().toISOString(),
          provider: route.id,
          requestId: request.id,
          type: "response.completed" as const,
          usage,
        };
        assertModelEvent(completed);
        yield completed;
      } finally {
        clearTimeout(timeout);
        streamOptions?.signal?.removeEventListener("abort", cancel);
        controller.abort();
      }
    },
  };
}
