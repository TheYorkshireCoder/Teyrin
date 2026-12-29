import { createHash } from "node:crypto";

import {
  MODEL_TOOL_PROTOCOL_LIMITS,
  assertModelEvent,
  assertModelRequest,
  parseModelToolArguments,
  type CanonicalMessage,
  type ModelAssistantContentBlock,
  type ModelEvent,
  type ModelExecutionPolicyV2,
  type ModelRequest,
  type ModelToolCallContentBlock,
  type ModelToolDefinition,
  type ModelUsage,
} from "@teyrin/contracts";

export type FetchImplementation = typeof fetch;

export interface ProviderCredentials {
  /** Request-scoped only. Never retain this value in application state or logs. */
  readonly apiKey: string;
}

/**
 * Trusted per-invocation ceilings. Callers may tighten the approved policy,
 * never widen it. The signal is request-scoped and is not persisted.
 */
/** A tool call the model is still writing. */
export interface ToolDraftV1 {
  readonly characters: number;
  readonly name?: string;
}

export interface ProviderInvocationOptionsV1 {
  /**
   * Told how much of a tool call has been written so far, by routes that
   * cannot stream the call itself. Only for showing progress.
   */
  readonly onToolDraft?: (draft: ToolDraftV1) => void;
  readonly maxCompletionTokens?: number;
  readonly maxPromptTokens?: number;
  readonly maxWallClockMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Optional per-request thinking-only stall timeout in milliseconds for
   * local Ollama Qwen 3 / Qwen 3.5 models.
   * - Pass `0` to disable thinking-stall abort/retry for coding, research,
   *   or thorough turns where extended thinking is expected.
   * - Pass a positive safe integer to override the stall timeout for a
   *   single quick turn.
   * - When omitted, high-effort turns (`reasoningEffort === "high"`) do
   *   NOT arm the 20s thinking-stall abort; other turns use the adapter's
   *   configured timeout.
   */
  readonly thinkingStallTimeoutMs?: number;
}

export interface ProviderRoute {
  readonly endpoint: string;
  readonly id: string;
  readonly kind: "direct" | "generic" | "openrouter";
}

export interface ProviderAdapter {
  readonly route: ProviderRoute;
  stream(
    request: ModelRequest,
    credentials: ProviderCredentials,
    options?: ProviderInvocationOptionsV1,
  ): AsyncIterable<ModelEvent>;
}

export interface BoundedProviderAdapterOptions {
  readonly fetchImplementation?: FetchImplementation;
  readonly policy: ModelExecutionPolicyV2;
}

export interface SseFrame {
  readonly data: string;
  readonly event?: string;
}

export function canonicalToolCallId(requestId: string, index: number): string {
  return (
    "call-" +
    createHash("sha256").update(requestId).digest("hex").slice(0, 48) +
    "-" +
    index
  );
}

const MAX_WIRE_TOOL_NAME_LENGTH = 64;
const VALID_WIRE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Deterministic, collision-safe, per-request reversible codec between Teyrin's
 * canonical dotted tool names (e.g. `web.search`, `mcp.github.list_prs`) and
 * provider-safe wire names matching `^[a-zA-Z0-9_-]{1,64}$`.
 *
 * Outbound encoding covers both current `request.tools` and historical
 * `tool_call`/`tool_result` blocks in `request.messages`. Inbound decoding is
 * strictly restricted to tools declared in `request.tools` so historical-only
 * tools can never be invoked when withdrawn from the current manifest.
 */
export interface WireToolNameCodec {
  /** Encodes a canonical tool name into a valid `^[a-zA-Z0-9_-]{1,64}$` wire name. */
  encode(canonicalName: string): string;
  /**
   * Decodes an inbound provider tool name back to the exact canonical tool name
   * declared in the current request's tool manifest, or `undefined` if
   * undeclared.
   */
  decode(wireName: string): string | undefined;
  /** True if any declared tool's wire name (or exact canonical name) starts with `prefix`. */
  hasWirePrefix(prefix: string): boolean;
  /** True if another declared tool's wire name is strictly longer and starts with `name`. */
  hasLongerWireName(name: string): boolean;
}

function sanitizeToolNameForWire(canonicalName: string): string {
  let base = canonicalName
    .replaceAll(".", "__")
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  if (base.length === 0) {
    base = "tool";
  }
  if (!/^[a-zA-Z_]/.test(base)) {
    base = "t_" + base;
  }
  return base;
}

export function createWireToolNameCodec(
  tools?: readonly ModelToolDefinition[],
  messages?: readonly CanonicalMessage[],
): WireToolNameCodec {
  const declaredCanonical = new Set<string>(
    tools?.map((tool) => tool.name) ?? [],
  );
  const allCanonical: string[] = [];
  const seenCanonical = new Set<string>();
  const recordCanonical = (name: string): void => {
    if (!seenCanonical.has(name)) {
      seenCanonical.add(name);
      allCanonical.push(name);
    }
  };

  for (const tool of tools ?? []) {
    recordCanonical(tool.name);
  }
  for (const message of messages ?? []) {
    for (const block of message.content) {
      if (block.type === "tool_call" || block.type === "tool_result") {
        recordCanonical(block.name);
      }
    }
  }

  const canonicalToWire = new Map<string, string>();
  const wireToCanonical = new Map<string, string>();
  const declaredWireToCanonical = new Map<string, string>();

  const allocateWireName = (canonicalName: string): string => {
    const existing = canonicalToWire.get(canonicalName);
    if (existing !== undefined) return existing;

    const base = sanitizeToolNameForWire(canonicalName);
    let candidate: string;
    if (
      base.length <= MAX_WIRE_TOOL_NAME_LENGTH &&
      VALID_WIRE_TOOL_NAME.test(base) &&
      !wireToCanonical.has(base)
    ) {
      candidate = base;
    } else {
      const hash = createHash("sha256")
        .update(canonicalName, "utf8")
        .digest("hex")
        .slice(0, 8);
      let attempt = 0;
      while (true) {
        const suffix = attempt === 0 ? `_${hash}` : `_${hash}_${attempt}`;
        const prefix = base.slice(
          0,
          Math.max(1, MAX_WIRE_TOOL_NAME_LENGTH - suffix.length),
        );
        const next = `${prefix}${suffix}`;
        if (!wireToCanonical.has(next)) {
          candidate = next;
          break;
        }
        attempt += 1;
      }
    }

    canonicalToWire.set(canonicalName, candidate);
    wireToCanonical.set(candidate, canonicalName);
    if (declaredCanonical.has(canonicalName)) {
      declaredWireToCanonical.set(candidate, canonicalName);
    }
    return candidate;
  };

  // Pass 1: preserve already-valid wire names verbatim so transformed names
  // never collide with or displace an existing valid identifier.
  for (const name of allCanonical) {
    if (VALID_WIRE_TOOL_NAME.test(name) && /^[a-zA-Z_]/.test(name)) {
      allocateWireName(name);
    }
  }
  // Pass 2: allocate deterministic encoded names for dotted / long / special names.
  for (const name of allCanonical) {
    allocateWireName(name);
  }

  return {
    decode(wireName: string): string | undefined {
      const mapped = declaredWireToCanonical.get(wireName);
      if (mapped !== undefined) return mapped;
      if (declaredCanonical.has(wireName)) return wireName;
      return undefined;
    },
    encode(canonicalName: string): string {
      return allocateWireName(canonicalName);
    },
    hasLongerWireName(name: string): boolean {
      for (const wireName of declaredWireToCanonical.keys()) {
        if (wireName !== name && wireName.startsWith(name)) return true;
      }
      for (const canonicalName of declaredCanonical) {
        if (canonicalName !== name && canonicalName.startsWith(name)) {
          return true;
        }
      }
      return false;
    },
    hasWirePrefix(prefix: string): boolean {
      for (const wireName of declaredWireToCanonical.keys()) {
        if (wireName.startsWith(prefix)) return true;
      }
      for (const canonicalName of declaredCanonical) {
        if (canonicalName.startsWith(prefix)) return true;
      }
      return false;
    },
  };
}

export function ensureEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  const localHttp =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "::1");
  if (url.protocol !== "https:" && !localHttp) {
    throw new TypeError(
      "Provider endpoint must use HTTPS unless it is loopback.",
    );
  }
  return url;
}

export function effectiveInvocationLimits(
  policyLimits: ModelExecutionPolicyV2["limits"],
  options: ProviderInvocationOptionsV1 | undefined,
): ModelExecutionPolicyV2["limits"] {
  const values = [
    ["maxPromptTokens", options?.maxPromptTokens],
    ["maxCompletionTokens", options?.maxCompletionTokens],
    ["maxWallClockMs", options?.maxWallClockMs],
  ] as const;
  for (const [name, value] of values) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new TypeError(
        "Provider invocation " + name + " must be a positive integer.",
      );
    }
  }
  if (
    options?.thinkingStallTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.thinkingStallTimeoutMs) ||
      options.thinkingStallTimeoutMs < 0)
  ) {
    throw new TypeError(
      "Provider invocation thinkingStallTimeoutMs must be a non-negative integer.",
    );
  }
  return {
    ...policyLimits,
    maxCompletionTokens: Math.min(
      policyLimits.maxCompletionTokens,
      options?.maxCompletionTokens ?? policyLimits.maxCompletionTokens,
    ),
    maxPromptTokens: Math.min(
      policyLimits.maxPromptTokens,
      options?.maxPromptTokens ?? policyLimits.maxPromptTokens,
    ),
    timeoutMs: Math.min(
      policyLimits.timeoutMs,
      options?.maxWallClockMs ?? policyLimits.timeoutMs,
    ),
  };
}

export function validateBoundedPolicyRequest(
  policy: ModelExecutionPolicyV2,
  request: ModelRequest,
  credentials: ProviderCredentials,
  effectiveLimits: ModelExecutionPolicyV2["limits"],
): void {
  assertModelRequest(request);
  const { endpointProfile } = policy;
  if (!endpointProfile.permittedModels.includes(request.model)) {
    throw new TypeError("Model is not approved by the endpoint profile.");
  }
  for (const classification of request.requirements.dataClassifications) {
    if (
      !policy.dataPolicy.allowedClassifications.includes(classification) ||
      !endpointProfile.dataHandling.acceptedClassifications.includes(
        classification,
      )
    ) {
      throw new TypeError(
        "Provider endpoint is not eligible for " + classification + " data.",
      );
    }
  }
  if (
    request.requirements.zeroRetention === true &&
    (!policy.dataPolicy.zeroRetentionRequired ||
      !endpointProfile.dataHandling.zeroRetention)
  ) {
    throw new TypeError(
      "Provider endpoint does not satisfy requested zero retention.",
    );
  }
  if (estimateRequestTokens(request) > effectiveLimits.maxPromptTokens) {
    throw new Error("Provider prompt exceeds approved token limit.");
  }
  if (!credentials.apiKey) {
    throw new TypeError("A request-scoped provider credential is required.");
  }
}

export function providerAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Provider stream was cancelled.");
}

/**
 * Fetch implementations are expected to honour AbortSignal, but a provider
 * adapter may be exercised with a test double or a platform implementation
 * that does not. Race the promise itself so the bounded invocation still
 * settles at its deadline and cannot strand a chat run.
 */
export function awaitProviderAbort<T>(
  operation: PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(providerAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(providerAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(operation).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) throw providerAbortError(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(providerAbortError(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  limits: ModelExecutionPolicyV2["limits"],
  signal?: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawBytes = 0;
  let currentEvent: string | undefined;

  try {
    while (true) {
      const next = await readWithAbort(reader, signal);
      if (next.done) break;
      rawBytes += next.value.byteLength;
      if (rawBytes > limits.maxBytes) {
        throw new Error("Provider stream exceeds approved limits (bytes).");
      }
      buffer += decoder.decode(next.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (Buffer.byteLength(buffer, "utf8") > limits.maxLineBytes) {
        throw new Error("Provider stream exceeds approved limits (line).");
      }
      for (const rawLine of lines) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (Buffer.byteLength(line, "utf8") > limits.maxLineBytes) {
          throw new Error("Provider stream exceeds approved limits (line).");
        }
        if (line === "") {
          currentEvent = undefined;
          continue;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (Buffer.byteLength(data, "utf8") > limits.maxEventBytes) {
          throw new Error("Provider stream exceeds approved limits (event).");
        }
        const event = currentEvent;
        currentEvent = undefined;
        yield event ? { data, event } : { data };
      }
    }

    buffer += decoder.decode();
    const trailing = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    if (Buffer.byteLength(trailing, "utf8") > limits.maxLineBytes) {
      throw new Error("Provider stream exceeds approved limits (line).");
    }
    if (trailing.startsWith("data:")) {
      const data = trailing.slice(5).trim();
      if (Buffer.byteLength(data, "utf8") > limits.maxEventBytes) {
        throw new Error("Provider stream exceeds approved limits (event).");
      }
      yield currentEvent ? { data, event: currentEvent } : { data };
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function toolCallCompletedEvent(
  requestId: string,
  index: number,
  toolCall: ModelToolCallContentBlock,
): ModelEvent {
  const event = {
    index,
    requestId,
    toolCall,
    type: "response.tool_call.completed" as const,
  };
  assertModelEvent(event);
  return event;
}

export function toolUsageFloor(
  usage: ModelUsage,
  argumentTokens: number,
): ModelUsage {
  if (argumentTokens === 0 || usage.completionTokens >= argumentTokens) {
    return usage;
  }
  const completionTokens = argumentTokens;
  return {
    ...(usage.cacheCreationTokens !== undefined
      ? { cacheCreationTokens: usage.cacheCreationTokens }
      : {}),
    ...(usage.cacheReadTokens !== undefined
      ? { cacheReadTokens: usage.cacheReadTokens }
      : {}),
    completionTokens,
    promptTokens: usage.promptTokens,
    totalTokens: Math.max(
      usage.totalTokens,
      usage.promptTokens + completionTokens,
    ),
  };
}

export function completionFloor(
  content: readonly ModelAssistantContentBlock[],
  argumentTokens: number,
): number {
  return (
    argumentTokens +
    content.reduce(
      (total, block) =>
        total + (block.type === "text" ? estimateTextTokens(block.text) : 0),
      0,
    )
  );
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end -= Math.max(1, Math.floor((end - maxBytes / 4) / 2));
  }
  return value.slice(0, Math.max(0, end));
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalises provider-emitted tool call JSON without crashing on recoverable
 * model formatting mistakes. Reserved authority keys and byte/depth ceilings
 * still fail closed; syntactically malformed JSON or non-object JSON is wrapped
 * in a safe JSON object so the canonical loop rejects it against the tool's
 * closed schema and returns a recoverable `tool_arguments_invalid` result.
 */
export function normaliseToolArgumentsForLoop(
  rawArgumentsJson: string,
): string {
  if (rawArgumentsJson.trim().length === 0) return "{}";
  if (
    Buffer.byteLength(rawArgumentsJson, "utf8") >
    MODEL_TOOL_PROTOCOL_LIMITS.maxArgumentBytesPerCall
  ) {
    throw new Error("Provider tool-call arguments exceed approved limits.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgumentsJson) as unknown;
  } catch {
    return JSON.stringify({
      malformedArgumentsJson: truncateUtf8(rawArgumentsJson, 32_768),
    });
  }
  if (!isPlainJsonObject(parsed)) {
    return JSON.stringify({
      malformedArgumentsJson: truncateUtf8(rawArgumentsJson, 32_768),
    });
  }
  // Enforce reserved authority keys and nesting/key safety bounds without
  // failing on schema mismatches so the upper loop can return a recoverable
  // tool_arguments_invalid error to the model.
  parseModelToolArguments(rawArgumentsJson);
  return rawArgumentsJson;
}

export function parseDataUrl(
  url: string,
): { readonly data: string; readonly mediaType: string } | undefined {
  const match = /^data:(image\/(?:gif|jpeg|png|webp));base64,([\s\S]+)$/i.exec(
    url,
  );
  if (!match) return undefined;
  return {
    data: match[2]!.replace(/\s+/g, ""),
    mediaType: match[1]!.toLowerCase(),
  };
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The prompt size enforced by the adapter. Tool descriptions, schemas, call
 * history and lower-trust results all count before provider egress.
 */
export function estimateRequestTokens(request: ModelRequest): number {
  const messageTokens = request.messages.reduce(
    (total, message) =>
      total +
      message.content.reduce((contentTotal, block) => {
        if (block.type === "text") {
          return contentTotal + estimateTextTokens(block.text);
        }
        if (block.type === "thinking") {
          return contentTotal + estimateTextTokens(block.thinking);
        }
        if (block.type === "image") {
          // Billed by pixels, not by the length of its data URL.
          return contentTotal + 1_600;
        }
        if (block.type === "tool_call") {
          return (
            contentTotal +
            estimateTextTokens(block.name) +
            estimateTextTokens(block.argumentsJson)
          );
        }
        return (
          contentTotal +
          estimateTextTokens(block.name) +
          estimateTextTokens(block.content) +
          (block.images?.length ?? 0) * 1_600
        );
      }, 0),
    0,
  );
  const toolTokens =
    request.tools?.reduce(
      (total, tool) =>
        total +
        estimateTextTokens(tool.name) +
        estimateTextTokens(tool.description) +
        estimateTextTokens(JSON.stringify(tool.inputSchema)),
      0,
    ) ?? 0;
  return messageTokens + toolTokens;
}

/** The same conservative estimate for one string, for caller-side budgeting. */
export function estimateTextTokens(value: string): number {
  return Math.max(1, Math.ceil(value.length / 4) + 4);
}
