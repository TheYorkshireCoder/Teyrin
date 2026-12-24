import {
  MODEL_TOOL_PROTOCOL_LIMITS,
  assertModelEvent,
  assertModelExecutionPolicyV2,
  assertModelProviderEventV2,
  assertModelToolCallContentBlock,
  type CanonicalMessage,
  type ImageContentBlock,
  type JsonObject,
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

const GEMINI_ENDPOINT_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_V1BETA_PREFIX = "/v1beta";
const SAFE_GEMINI_MODEL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface GeminiPart {
  readonly functionCall?: {
    readonly args?: Record<string, unknown>;
    readonly id?: string;
    readonly name?: string;
  };
  readonly text?: string;
  readonly thought?: boolean;
  readonly thoughtSignature?: string;
}

interface GeminiChunk {
  readonly candidates?: readonly {
    readonly content?: {
      readonly parts?: readonly GeminiPart[];
      readonly role?: string;
    };
    readonly finishReason?: string;
    readonly index?: number;
  }[];
  readonly error?: {
    readonly code?: number | string;
    readonly message?: string;
    readonly status?: string;
  };
  readonly usageMetadata?: {
    readonly cachedContentTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly promptTokenCount?: number;
    readonly thoughtsTokenCount?: number;
    readonly totalTokenCount?: number;
  };
}

interface GeminiContent {
  readonly parts: Record<string, unknown>[];
  readonly role: "model" | "user";
}

function geminiStreamUrl(model: string): URL {
  const bare = model.startsWith("models/") ? model.slice(7) : model;
  if (!SAFE_GEMINI_MODEL_SEGMENT.test(bare) || bare.includes("..")) {
    throw new TypeError("Gemini model identifier is invalid.");
  }
  return new URL(
    `${GEMINI_V1BETA_PREFIX}/models/${encodeURIComponent(bare)}:streamGenerateContent?alt=sse`,
    GEMINI_ENDPOINT_ORIGIN,
  );
}

function geminiImagePart(image: ImageContentBlock): Record<string, unknown> {
  const parsed = parseDataUrl(image.url);
  if (parsed) {
    return {
      inlineData: {
        data: parsed.data,
        mimeType: parsed.mediaType,
      },
    };
  }
  return {
    fileData: {
      fileUri: image.url,
      mimeType: image.mediaType,
    },
  };
}

function appendGeminiContent(
  target: GeminiContent[],
  role: "model" | "user",
  parts: readonly Record<string, unknown>[],
): void {
  if (parts.length === 0) return;
  const previous = target.at(-1);
  if (previous && previous.role === role) {
    previous.parts.push(...parts);
    return;
  }
  target.push({ parts: [...parts], role });
}

function parseToolCallArgs(argumentsJson: string): Record<string, unknown> {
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
    // Fallback to empty object for unparseable historical payload.
  }
  return {};
}

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "const",
]);

export function stripGeminiUnsupportedSchemaFields(
  schema: JsonObject,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    if (
      key === "properties" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const properties: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        if (
          propSchema &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
        ) {
          properties[propName] = stripGeminiUnsupportedSchemaFields(
            propSchema as JsonObject,
          );
        }
      }
      result.properties = properties;
      continue;
    }
    if (key === "items") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        result.items = stripGeminiUnsupportedSchemaFields(value as JsonObject);
        continue;
      }
      if (Array.isArray(value)) {
        result.items = value.map((item) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? stripGeminiUnsupportedSchemaFields(item as JsonObject)
            : item,
        );
        continue;
      }
    }
    if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
      result[key] = value.map((branch) =>
        branch && typeof branch === "object" && !Array.isArray(branch)
          ? stripGeminiUnsupportedSchemaFields(branch as JsonObject)
          : branch,
      );
      continue;
    }
    result[key] = value;
  }
  return result;
}

function serializeGeminiMessages(
  messages: readonly CanonicalMessage[],
  codec: WireToolNameCodec,
): {
  readonly contents: readonly GeminiContent[];
  readonly systemInstruction?: Record<string, unknown>;
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      for (const block of message.content) {
        if (block.type === "text") systemParts.push(block.text);
      }
      continue;
    }

    if (message.role === "user") {
      const parts: Record<string, unknown>[] = [];
      for (const block of message.content) {
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else if (block.type === "image") {
          parts.push(geminiImagePart(block));
        }
      }
      appendGeminiContent(contents, "user", parts);
      continue;
    }

    if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      const hasToolCalls = message.content.some(
        (block) => block.type === "tool_call",
      );
      let pendingSignature: string | undefined;
      for (const block of message.content) {
        if (block.type === "thinking") {
          if (block.thinking.length > 0) {
            parts.push({
              text: block.thinking,
              thought: true,
              ...(block.signature ? { thoughtSignature: block.signature } : {}),
            });
            if (block.signature && hasToolCalls) {
              pendingSignature = block.signature;
            }
          } else if (block.signature) {
            pendingSignature = block.signature;
          }
        } else if (block.type === "text") {
          if (hasToolCalls) {
            parts.push({ text: block.text });
          } else {
            parts.push({
              text: block.text,
              ...(pendingSignature
                ? { thoughtSignature: pendingSignature }
                : {}),
            });
            pendingSignature = undefined;
          }
        } else if (block.type === "tool_call") {
          parts.push({
            functionCall: {
              args: parseToolCallArgs(block.argumentsJson),
              id: block.id,
              name: codec.encode(block.name),
            },
            ...(pendingSignature ? { thoughtSignature: pendingSignature } : {}),
          });
          pendingSignature = undefined;
        }
      }
      if (pendingSignature) {
        parts.push({
          text: "",
          thought: true,
          thoughtSignature: pendingSignature,
        });
      }
      appendGeminiContent(contents, "model", parts);
      continue;
    }

    // Tool results map to user-role functionResponse parts.
    const result = message.content[0];
    if (!result || result.type !== "tool_result") {
      throw new TypeError("Canonical tool result is invalid.");
    }
    const responsePayload: Record<string, unknown> =
      result.status === "error"
        ? { error: result.content }
        : { output: result.content };
    const functionResponse: Record<string, unknown> = {
      id: result.toolCallId,
      name: codec.encode(result.name),
      response: responsePayload,
      ...(result.images && result.images.length > 0
        ? {
            parts: result.images.map((image) => geminiImagePart(image)),
          }
        : {}),
    };
    appendGeminiContent(contents, "user", [{ functionResponse }]);
  }

  const systemText = systemParts.join("\n\n");
  return {
    contents,
    ...(systemText
      ? { systemInstruction: { parts: [{ text: systemText }] } }
      : {}),
  };
}

function serializeGeminiTools(
  request: ModelRequest,
  codec: WireToolNameCodec,
): Record<string, unknown> {
  if (!request.tools || request.tools.length === 0) return {};
  const functionDeclarations = request.tools.map((tool) => ({
    description: tool.description,
    name: codec.encode(tool.name),
    parameters: stripGeminiUnsupportedSchemaFields(tool.inputSchema),
  }));

  const choice = request.toolChoice;
  let functionCallingConfig: Record<string, unknown>;
  if (choice === "none") {
    functionCallingConfig = { mode: "NONE" };
  } else if (choice === "required") {
    functionCallingConfig = { mode: "ANY" };
  } else if (typeof choice === "object" && choice !== null) {
    functionCallingConfig = {
      allowedFunctionNames: [codec.encode(choice.name)],
      mode: "ANY",
    };
  } else {
    functionCallingConfig = { mode: "AUTO" };
  }

  return {
    toolConfig: { functionCallingConfig },
    tools: [{ functionDeclarations }],
  };
}

function normaliseGeminiFinishReason(
  reason: string | undefined,
  hasToolCalls: boolean,
): ModelFinishReason {
  if (hasToolCalls) return "tool_call";
  if (reason === "STOP") return "stop";
  if (reason === "MAX_TOKENS") return "length";
  return "unknown";
}

/**
 * Creates a bounded direct adapter for the native Google Gemini streaming API
 * (`https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse`),
 * authenticating exclusively via the `x-goog-api-key` header.
 */
export function createDirectGeminiAdapter(
  options: BoundedProviderAdapterOptions,
): ProviderAdapter {
  const policy = options.policy;
  assertModelExecutionPolicyV2(policy);
  const { endpointProfile, limits } = policy;
  const endpoint = ensureEndpoint(endpointProfile.endpoint);
  if (
    endpoint.origin !== GEMINI_ENDPOINT_ORIGIN ||
    !endpoint.pathname.startsWith(GEMINI_V1BETA_PREFIX)
  ) {
    throw new TypeError(
      "Direct Gemini adapter requires its fixed HTTPS v1beta endpoint.",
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

      const targetUrl = geminiStreamUrl(request.model);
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
        const { contents, systemInstruction } = serializeGeminiMessages(
          request.messages,
          codec,
        );
        const body: Record<string, unknown> = {
          contents,
          generationConfig: {
            maxOutputTokens: effectiveLimits.maxCompletionTokens,
          },
          ...(systemInstruction ? { systemInstruction } : {}),
          ...serializeGeminiTools(request, codec),
        };

        const response = await awaitProviderAbort(
          fetchImplementation(targetUrl, {
            body: JSON.stringify(body),
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": credentials.apiKey,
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
        let chunks = 0;
        let textDeltaIndex = 0;
        let thinkingDeltaIndex = 0;
        let totalArgumentBytes = 0;
        let accumulatedText = "";
        let accumulatedThinking = "";
        let thoughtSignature: string | undefined;
        let rawFinishReason: string | undefined;
        const toolCalls: {
          readonly index: number;
          readonly toolCall: ModelToolCallContentBlock;
        }[] = [];
        let usage: ModelUsage = {
          completionTokens: 0,
          promptTokens: 0,
          totalTokens: 0,
        };

        for await (const frame of readSseEvents(
          response.body,
          effectiveLimits,
          controller.signal,
        )) {
          chunks += 1;
          if (chunks > effectiveLimits.maxChunks) {
            throw new Error("Provider stream exceeds approved limits.");
          }
          if (!frame.data || frame.data === "[DONE]") continue;
          let chunk: GeminiChunk;
          try {
            chunk = JSON.parse(frame.data) as GeminiChunk;
          } catch {
            throw new Error("Provider emitted an invalid streaming event.");
          }
          if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
            throw new Error("Provider emitted an invalid streaming event.");
          }
          if (chunk.error !== undefined) {
            const summary = summariseProviderStreamError(chunk);
            throw new Error(
              summary
                ? `Provider emitted an in-stream error. (${summary})`
                : "Provider emitted an in-stream error.",
            );
          }
          if (chunk.candidates && chunk.candidates.length > 1) {
            throw new Error("Provider emitted multiple completion choices.");
          }

          const candidate = chunk.candidates?.[0];
          const parts = candidate?.content?.parts ?? [];
          for (const part of parts) {
            if (
              typeof part.thoughtSignature === "string" &&
              part.thoughtSignature.length > 0
            ) {
              thoughtSignature = part.thoughtSignature;
            }
            if (part.thought === true) {
              const thoughtText =
                typeof part.text === "string" ? part.text : "";
              if (thoughtText.length > 0) {
                accumulatedThinking += thoughtText;
              }
              if (thoughtText.length > 0 || part.thoughtSignature) {
                const delta = {
                  delta: thoughtText,
                  index: thinkingDeltaIndex,
                  requestId: request.id,
                  ...(part.thoughtSignature
                    ? { signature: part.thoughtSignature }
                    : {}),
                  type: "thinking_delta" as const,
                };
                thinkingDeltaIndex += 1;
                assertModelEvent(delta);
                yield delta;
              }
              continue;
            }
            if (typeof part.text === "string" && part.text.length > 0) {
              accumulatedText += part.text;
              const providerDelta = {
                delta: part.text,
                index: textDeltaIndex,
                requestId: request.id,
                type: "response.delta" as const,
              };
              assertModelProviderEventV2(providerDelta);
              const delta = {
                delta: { text: part.text, type: "text" as const },
                index: textDeltaIndex,
                requestId: request.id,
                type: "response.delta" as const,
              };
              textDeltaIndex += 1;
              assertModelEvent(delta);
              yield delta;
              continue;
            }
            if (part.functionCall) {
              if (!definitions) {
                throw new Error(
                  "Provider emitted a tool call without an offered manifest.",
                );
              }
              if (toolCalls.length >= MODEL_TOOL_PROTOCOL_LIMITS.maxCalls) {
                throw new Error("Provider emitted too many tool calls.");
              }
              const rawName = part.functionCall.name;
              const name =
                typeof rawName === "string" ? codec.decode(rawName) : undefined;
              if (!name || !definitions.has(name)) {
                throw new Error("Provider requested an unavailable tool.");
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
              if (request.parallelToolCalls === false && toolCalls.length > 0) {
                throw new Error(
                  "Provider emitted parallel tool calls when disabled.",
                );
              }
              const toolIndex = toolCalls.length;
              const canonicalId = canonicalToolCallId(request.id, toolIndex);
              const rawArgs = JSON.stringify(part.functionCall.args ?? {});
              const bytes = Buffer.byteLength(rawArgs, "utf8");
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
              const safeArgumentsJson = normaliseToolArgumentsForLoop(rawArgs);
              const toolStarted = {
                index: toolIndex,
                name,
                requestId: request.id,
                toolCallId: canonicalId,
                type: "response.tool_call.started" as const,
              };
              assertModelEvent(toolStarted);
              yield toolStarted;

              if (safeArgumentsJson.length > 0) {
                const argDelta = {
                  delta: safeArgumentsJson,
                  index: toolIndex,
                  requestId: request.id,
                  toolCallId: canonicalId,
                  type: "response.tool_call.arguments.delta" as const,
                };
                assertModelEvent(argDelta);
                yield argDelta;
              }

              const toolCall: ModelToolCallContentBlock = {
                argumentsJson: safeArgumentsJson,
                id: canonicalId,
                name,
                type: "tool_call",
              };
              assertModelToolCallContentBlock(toolCall);
              toolCalls.push({ index: toolIndex, toolCall });
            }
          }

          if (candidate?.finishReason) {
            rawFinishReason = candidate.finishReason;
          }

          if (chunk.usageMetadata) {
            const meta = chunk.usageMetadata;
            const promptTokens = isNonNegativeSafeInt(meta.promptTokenCount)
              ? meta.promptTokenCount
              : usage.promptTokens;
            const candidateTokens = isNonNegativeSafeInt(
              meta.candidatesTokenCount,
            )
              ? meta.candidatesTokenCount
              : 0;
            const thoughtsTokens = isNonNegativeSafeInt(meta.thoughtsTokenCount)
              ? meta.thoughtsTokenCount
              : 0;
            const completionTokens =
              candidateTokens + thoughtsTokens > 0
                ? candidateTokens + thoughtsTokens
                : usage.completionTokens;
            const cacheReadTokens = isNonNegativeSafeInt(
              meta.cachedContentTokenCount,
            )
              ? meta.cachedContentTokenCount
              : usage.cacheReadTokens;
            const totalTokens = Math.max(
              isNonNegativeSafeInt(meta.totalTokenCount)
                ? meta.totalTokenCount
                : 0,
              promptTokens + completionTokens,
            );
            usage = {
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              completionTokens,
              promptTokens,
              totalTokens,
            };
            if (usage.completionTokens > effectiveLimits.maxCompletionTokens) {
              throw new Error(
                "Provider completion exceeds approved token limit.",
              );
            }
          }
        }

        const finishReason = normaliseGeminiFinishReason(
          rawFinishReason,
          toolCalls.length > 0,
        );
        if (finishReason === "unknown" && toolCalls.length === 0) {
          throw new Error("Provider stream ended without a terminal event.");
        }
        if (
          (request.toolChoice === "required" ||
            typeof request.toolChoice === "object") &&
          toolCalls.length === 0
        ) {
          throw new Error("Provider did not satisfy the required tool choice.");
        }

        const content: ModelAssistantContentBlock[] = [];
        if (accumulatedThinking.length > 0 || thoughtSignature !== undefined) {
          const thinkingBlock: ThinkingContentBlock = {
            ...(thoughtSignature ? { signature: thoughtSignature } : {}),
            thinking: accumulatedThinking,
            type: "thinking",
          };
          content.push(thinkingBlock);
        }
        if (accumulatedText.length > 0) {
          content.push({ text: accumulatedText, type: "text" });
        }
        for (const item of toolCalls) {
          content.push(item.toolCall);
        }

        const argumentTokens = toolCalls.reduce(
          (total, item) =>
            total + estimateTextTokens(item.toolCall.argumentsJson),
          0,
        );
        usage = toolUsageFloor(usage, argumentTokens);
        if (
          usage.completionTokens > effectiveLimits.maxCompletionTokens ||
          completionFloor(content, argumentTokens) >
            effectiveLimits.maxCompletionTokens
        ) {
          throw new Error("Provider completion exceeds approved token limit.");
        }

        for (const item of toolCalls) {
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
