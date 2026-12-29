import type { FetchImplementation } from "./adapter-shared.js";

/*
 * Ollama's OpenAI-compatible endpoint can't be told how much of a chat to keep.
 * It uses a small default, often 4,096 tokens, and drops the oldest messages
 * without saying so. Its own `/api/chat` takes the size, so this carries the
 * same request there and hands the answer back in the form the OpenAI-compatible
 * adapter already checks. Another kind of local server gets the request as it was.
 */

const COMPLETIONS_PATH = "/v1/chat/completions";
const LOOKUP_TIMEOUT_MS = 2_500;
const MAX_LINE_CHARS = 5_000_000;

export const DEFAULT_OLLAMA_THINKING_STALL_TIMEOUT_MS = 20_000;

export function isOllamaQwen3ThinkingModel(model: string): boolean {
  return /^qwen3(?:\.\d+)?(?::|$)/iu.test(model.trim());
}

export class OllamaThinkingStallError extends Error {
  constructor() {
    super("Local Ollama model stalled in thinking without emitting an answer.");
    this.name = "OllamaThinkingStallError";
  }
}

export function resolveThinkingStallTimeoutMs(
  timeoutMs: number | undefined,
): number {
  if (timeoutMs === undefined) {
    return DEFAULT_OLLAMA_THINKING_STALL_TIMEOUT_MS;
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError(
      "Provider thinkingStallTimeoutMs must be a non-negative integer.",
    );
  }
  return timeoutMs;
}

export function resolveRequestThinkingStallTimeoutMs(options: {
  readonly configuredTimeoutMs: number;
  readonly invocationTimeoutMs: number | undefined;
  readonly reasoningEffort: string | undefined;
}): number {
  const { configuredTimeoutMs, invocationTimeoutMs, reasoningEffort } = options;
  if (invocationTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(invocationTimeoutMs) || invocationTimeoutMs < 0) {
      throw new TypeError(
        "Provider invocation thinkingStallTimeoutMs must be a non-negative integer.",
      );
    }
    return invocationTimeoutMs;
  }
  if (reasoningEffort === "high") {
    return 0;
  }
  return configuredTimeoutMs;
}

export interface ThinkingStallGuard {
  readonly clear: () => void;
  readonly hasOutput: () => boolean;
  readonly isStalled: () => boolean;
  readonly markOutput: () => void;
  readonly noteThinking: () => boolean;
}

export function createThinkingStallGuard(options: {
  readonly abortAttempt: (reason: Error) => void;
  readonly enabled: boolean;
  readonly isParentAborted: () => boolean;
  readonly timeoutMs: number;
}): ThinkingStallGuard {
  const active = options.enabled && options.timeoutMs > 0;
  let startedAtMs: number | undefined;
  let hasAnswerOrToolOutput = false;
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const trigger = () => {
    if (
      !active ||
      hasAnswerOrToolOutput ||
      stalled ||
      options.isParentAborted()
    ) {
      return;
    }
    stalled = true;
    clear();
    options.abortAttempt(new OllamaThinkingStallError());
  };

  return {
    clear,
    hasOutput: () => hasAnswerOrToolOutput,
    isStalled: () => stalled,
    markOutput() {
      hasAnswerOrToolOutput = true;
      clear();
    },
    noteThinking() {
      if (
        !active ||
        hasAnswerOrToolOutput ||
        stalled ||
        options.isParentAborted()
      ) {
        return stalled;
      }
      const now = performance.now();
      if (startedAtMs === undefined) {
        startedAtMs = now;
        timer = setTimeout(trigger, options.timeoutMs);
        return false;
      }
      if (now - startedAtMs >= options.timeoutMs) {
        trigger();
      }
      return stalled;
    },
  };
}

export interface OllamaChatFetchOptions {
  /** Room wanted for a model's whole chat, including its reply. */
  readonly contextTokensFor: (model: string) => number;
  /**
   * Set by callers (such as the bounded provider adapter) that already own the
   * thinking-stall retry loop so the stall guard does not fire twice.
   */
  readonly disableThinkingStallRetry?: boolean;
  readonly fetchImplementation?: FetchImplementation;
  /**
   * Maximum milliseconds a local Ollama Qwen 3 / Qwen 3.5 stream may emit only
   * thinking chunks (with zero answer content and zero tool calls) before
   * aborting and retrying once with `think: false`. Defaults to 20,000 ms.
   * Pass `0` to disable thinking-stall abort/retry; high-effort requests
   * (`reasoning_effort: "high"`) never arm the stall abort.
   */
  readonly thinkingStallTimeoutMs?: number;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns nothing when a message has a part `/api/chat` can't take. */
function nativeMessage(message: unknown): Json | undefined {
  if (!isRecord(message)) return undefined;
  const images: string[] = [];
  let content = "";
  if (typeof message["content"] === "string") {
    content = message["content"];
  } else if (Array.isArray(message["content"])) {
    const texts: string[] = [];
    for (const part of message["content"] as readonly unknown[]) {
      if (!isRecord(part)) return undefined;
      if (part["type"] === "text" && typeof part["text"] === "string") {
        texts.push(part["text"]);
        continue;
      }
      const image = part["image_url"];
      const url = isRecord(image) ? image["url"] : undefined;
      const data =
        typeof url === "string"
          ? /^data:image\/[a-z0-9.+-]+;base64,(.+)$/isu.exec(url)?.[1]
          : undefined;
      if (!data) return undefined;
      images.push(data);
    }
    content = texts.join("\n");
  }
  const calls: Json[] = [];
  if (Array.isArray(message["tool_calls"])) {
    for (const call of message["tool_calls"] as readonly unknown[]) {
      const fn = isRecord(call) ? call["function"] : undefined;
      if (!isRecord(call) || !isRecord(fn)) return undefined;
      let args: unknown = fn["arguments"];
      if (typeof args === "string") {
        try {
          args = JSON.parse(args) as unknown;
        } catch {
          return undefined;
        }
      }
      if (!isRecord(args)) return undefined;
      calls.push({
        ...(typeof call["id"] === "string" ? { id: call["id"] } : {}),
        function: { arguments: args, name: fn["name"] },
      });
    }
  }
  return {
    content,
    ...(images.length > 0 ? { images } : {}),
    role: message["role"],
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
    ...(message["role"] === "tool"
      ? { tool_call_id: message["tool_call_id"], tool_name: message["name"] }
      : {}),
  };
}

function nativeBody(body: Json, contextTokens: number): Json | undefined {
  if (!Array.isArray(body["messages"]) || body["stream"] !== true) {
    return undefined;
  }
  const messages = (body["messages"] as readonly unknown[]).map(nativeMessage);
  if (messages.some((message) => message === undefined)) return undefined;
  const limit = body["max_completion_tokens"] ?? body["max_tokens"];
  const effort = body["reasoning_effort"];
  return {
    messages,
    model: body["model"],
    options: {
      num_ctx: contextTokens,
      ...(typeof limit === "number" ? { num_predict: limit } : {}),
      ...(typeof body["temperature"] === "number"
        ? { temperature: body["temperature"] }
        : {}),
    },
    stream: true,
    ...(typeof effort === "string" ? { think: effort !== "none" } : {}),
    ...(Array.isArray(body["tools"]) && body["tool_choice"] !== "none"
      ? { tools: body["tools"] }
      : {}),
  };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

/** One parsed event of `/api/chat` as the server-sent events of a completion. */
function toSseFramesFromEvent(
  event: unknown,
  state: { calls: number; id: string },
): readonly string[] {
  if (!isRecord(event)) throw new Error("Local Ollama sent a malformed reply.");
  if (typeof event["error"] === "string") {
    return [`data: ${JSON.stringify({ error: { message: event["error"] } })}`];
  }
  const base = {
    created: 0,
    id: state.id,
    model: event["model"],
    object: "chat.completion.chunk",
  };
  const frames: string[] = [];
  const message = isRecord(event["message"]) ? event["message"] : {};
  const delta: Json = {};
  if (typeof message["content"] === "string" && message["content"] !== "") {
    delta["content"] = message["content"];
  }
  if (typeof message["thinking"] === "string" && message["thinking"] !== "") {
    delta["reasoning"] = message["thinking"];
  }
  if (Array.isArray(message["tool_calls"])) {
    delta["tool_calls"] = (message["tool_calls"] as readonly unknown[]).map(
      (call) => {
        const fn = isRecord(call) ? call["function"] : undefined;
        if (!isRecord(call) || !isRecord(fn)) {
          throw new Error("Local Ollama sent a malformed tool call.");
        }
        const index = state.calls++;
        return {
          function: {
            arguments: JSON.stringify(fn["arguments"] ?? {}),
            name: fn["name"],
          },
          id:
            typeof call["id"] === "string" && call["id"] !== ""
              ? call["id"]
              : `call_${state.id}_${index}`,
          index,
          type: "function",
        };
      },
    );
  }
  if (Object.keys(delta).length > 0) {
    frames.push(
      `data: ${JSON.stringify({ ...base, choices: [{ delta: { role: "assistant", ...delta }, finish_reason: null, index: 0 }] })}`,
    );
  }
  if (event["done"] === true) {
    const reason =
      event["done_reason"] === "length"
        ? "length"
        : state.calls > 0
          ? "tool_calls"
          : "stop";
    const prompt = tokenCount(event["prompt_eval_count"]);
    const completion = tokenCount(event["eval_count"]);
    frames.push(
      `data: ${JSON.stringify({ ...base, choices: [{ delta: {}, finish_reason: reason, index: 0 }] })}`,
      `data: ${JSON.stringify({ ...base, choices: [], usage: { completion_tokens: completion, prompt_tokens: prompt, total_tokens: prompt + completion } })}`,
      "data: [DONE]",
    );
  }
  return frames;
}

/** One line of `/api/chat` as the server-sent events of a completion. */
function toSseFrames(
  line: string,
  state: { calls: number; id: string },
): readonly string[] {
  return toSseFramesFromEvent(JSON.parse(line) as unknown, state);
}

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Local Ollama stream was cancelled.");
}

function awaitSignal<T>(
  operation: PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReasonError(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortReasonError(signal));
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

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return awaitSignal(reader.read(), signal);
}

async function readOllamaErrorMessage(response: Response): Promise<string> {
  const text = await response.text();
  let message = text;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && typeof parsed["error"] === "string") {
      message = parsed["error"];
    }
  } catch {
    // Kept as plain text.
  }
  return message;
}

function createThinkingStallGuardedStream(options: {
  readonly attemptController: AbortController;
  readonly chatUrl: URL;
  readonly fetchImplementation: FetchImplementation;
  readonly forwardUserAbort: () => void;
  readonly init: RequestInit;
  readonly initialBody: ReadableStream<Uint8Array>;
  readonly nativePayload: Json;
  readonly thinkingStallTimeoutMs: number;
  readonly userSignal: AbortSignal | null | undefined;
}): ReadableStream<Uint8Array> {
  const {
    attemptController,
    chatUrl,
    fetchImplementation,
    forwardUserAbort,
    init,
    initialBody,
    nativePayload,
    thinkingStallTimeoutMs,
    userSignal,
  } = options;
  let cancelled = false;
  let activeController = attemptController;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let activeUserAbortHandler: (() => void) | undefined = forwardUserAbort;
  let activeGuard: ThinkingStallGuard | undefined;

  const detachUserAbort = () => {
    if (userSignal && activeUserAbortHandler) {
      userSignal.removeEventListener("abort", activeUserAbortHandler);
      activeUserAbortHandler = undefined;
    }
  };

  return new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelled = true;
      activeGuard?.clear();
      detachUserAbort();
      activeController.abort(
        reason instanceof Error
          ? reason
          : new Error("Local Ollama stream was cancelled."),
      );
      void activeReader?.cancel().catch(() => undefined);
    },
    start(controller) {
      const encoder = new TextEncoder();
      const state = { calls: 0, id: `ollama_${Date.now().toString(36)}` };

      const pumpAttempt = async (
        body: ReadableStream<Uint8Array>,
        signal: AbortSignal,
        guard: ThinkingStallGuard | undefined,
      ): Promise<"completed" | "stalled"> => {
        const decoder = new TextDecoder();
        const reader = body.getReader();
        activeReader = reader;
        activeGuard = guard;
        let pending = "";

        const emitLine = (line: string): boolean => {
          if (line.trim() === "") return false;
          const event = JSON.parse(line) as unknown;
          if (!isRecord(event)) {
            throw new Error("Local Ollama sent a malformed reply.");
          }
          if (guard) {
            const message = isRecord(event["message"])
              ? event["message"]
              : undefined;
            const hasContent =
              typeof message?.["content"] === "string" &&
              message["content"].length > 0;
            const hasToolCalls =
              Array.isArray(message?.["tool_calls"]) &&
              message["tool_calls"].length > 0;
            const hasThinking =
              typeof message?.["thinking"] === "string" &&
              message["thinking"].length > 0;
            if (hasContent || hasToolCalls) {
              guard.markOutput();
            } else if (hasThinking) {
              if (guard.noteThinking()) {
                return true;
              }
            }
            if (event["done"] === true || typeof event["error"] === "string") {
              guard.clear();
            }
          }
          for (const frame of toSseFramesFromEvent(event, state)) {
            controller.enqueue(encoder.encode(`${frame}\n\n`));
          }
          return false;
        };

        try {
          while (!cancelled) {
            const next = await readChunkWithAbort(reader, signal);
            if (next.done) break;
            const lines = (
              pending + decoder.decode(next.value, { stream: true })
            ).split("\n");
            pending = lines.pop() ?? "";
            if (pending.length > MAX_LINE_CHARS) {
              throw new Error("Local Ollama sent an oversized reply.");
            }
            for (const line of lines) {
              if (emitLine(line)) return "stalled";
            }
          }
          if (!cancelled) {
            const trailing = pending + decoder.decode();
            if (emitLine(trailing)) return "stalled";
          }
          return "completed";
        } catch (error) {
          if (
            guard &&
            (error instanceof OllamaThinkingStallError || guard.isStalled()) &&
            !guard.hasOutput() &&
            !userSignal?.aborted &&
            !cancelled
          ) {
            return "stalled";
          }
          throw error;
        } finally {
          guard?.clear();
          if (activeGuard === guard) activeGuard = undefined;
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          if (activeReader === reader) activeReader = undefined;
        }
      };

      void (async () => {
        try {
          const guard = createThinkingStallGuard({
            abortAttempt: (reason) => attemptController.abort(reason),
            enabled: true,
            isParentAborted: () => cancelled || userSignal?.aborted === true,
            timeoutMs: thinkingStallTimeoutMs,
          });
          const outcome = await pumpAttempt(
            initialBody,
            attemptController.signal,
            guard,
          );
          if (
            outcome === "stalled" &&
            !cancelled &&
            !userSignal?.aborted &&
            !guard.hasOutput()
          ) {
            detachUserAbort();
            const retryController = new AbortController();
            activeController = retryController;
            const forwardRetryAbort = () => {
              retryController.abort(
                userSignal?.reason ??
                  new Error("Local Ollama stream was cancelled."),
              );
            };
            if (userSignal) {
              activeUserAbortHandler = forwardRetryAbort;
              if (userSignal.aborted) {
                forwardRetryAbort();
              } else {
                userSignal.addEventListener("abort", forwardRetryAbort, {
                  once: true,
                });
              }
            }
            const retryResponse = await awaitSignal(
              fetchImplementation(chatUrl, {
                ...init,
                body: JSON.stringify({
                  ...nativePayload,
                  think: false,
                }),
                signal: retryController.signal,
              }),
              retryController.signal,
            );
            if (!retryResponse.ok) {
              const message = await readOllamaErrorMessage(retryResponse);
              if (!cancelled) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ error: { message } })}\n\n`,
                  ),
                );
              }
            } else if (!retryResponse.body) {
              throw new Error("Local Ollama returned an empty retry response.");
            } else {
              await pumpAttempt(
                retryResponse.body,
                retryController.signal,
                undefined,
              );
            }
          }
          if (userSignal?.aborted) {
            throw abortReasonError(userSignal);
          }
          if (!cancelled) {
            controller.close();
          }
        } catch (error) {
          if (!cancelled) {
            controller.error(error);
          }
        } finally {
          activeGuard?.clear();
          detachUserAbort();
        }
      })();
    },
  });
}

function asCompletionStream(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = { calls: 0, id: `ollama_${Date.now().toString(36)}` };
  let pending = "";
  const emit = (
    line: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    if (line.trim() === "") return;
    for (const frame of toSseFrames(line, state)) {
      controller.enqueue(encoder.encode(`${frame}\n\n`));
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush(controller) {
        emit(pending + decoder.decode(), controller);
      },
      transform(chunk, controller) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split(
          "\n",
        );
        pending = lines.pop() ?? "";
        if (pending.length > MAX_LINE_CHARS) {
          throw new Error("Local Ollama sent an oversized reply.");
        }
        for (const line of lines) emit(line, controller);
      },
    }),
  );
}

/**
 * The size to ask for. A model already loaded with enough room keeps its size,
 * because Ollama loads it again from scratch whenever the size changes. A larger
 * size the person set for the model themselves is kept. Nothing comes back when
 * the server isn't Ollama.
 */
async function chooseContextTokens(
  fetchImplementation: FetchImplementation,
  origin: string,
  model: string,
  wanted: number,
  signal: AbortSignal | null | undefined,
): Promise<number | undefined> {
  const lookup = async (path: string, init: RequestInit): Promise<Json> => {
    try {
      const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
      const response = await fetchImplementation(new URL(path, origin), {
        ...init,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const value = response.ok ? ((await response.json()) as unknown) : {};
      return isRecord(value) ? value : {};
    } catch {
      return {};
    }
  };
  const running = (await lookup("/api/ps", { method: "GET" }))["models"];
  if (!Array.isArray(running)) return undefined;
  const names = new Set([model, `${model}:latest`]);
  const loaded = (running as readonly unknown[])
    .filter(isRecord)
    .find(
      (entry) =>
        names.has(String(entry["name"])) || names.has(String(entry["model"])),
    )?.["context_length"];
  if (typeof loaded === "number" && loaded >= wanted) return loaded;

  const shown = await lookup("/api/show", {
    body: JSON.stringify({ model }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const own = Number(
    /^num_ctx\s+(\d+)\s*$/mu.exec(String(shown["parameters"] ?? ""))?.[1] ?? 0,
  );
  const info = isRecord(shown["model_info"]) ? shown["model_info"] : {};
  const most = Object.entries(info).find(([key]) =>
    key.endsWith(".context_length"),
  )?.[1];
  const size = Math.max(own, wanted);
  return typeof most === "number" && most > 0 ? Math.min(size, most) : size;
}

export function createOllamaChatFetch(
  options: OllamaChatFetchOptions,
): FetchImplementation {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const thinkingStallTimeoutMs = resolveThinkingStallTimeoutMs(
    options.thinkingStallTimeoutMs,
  );
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const asItWas = () => fetchImplementation(input, init);
    if (url.pathname !== COMPLETIONS_PATH || typeof init?.body !== "string") {
      return asItWas();
    }
    const body = JSON.parse(init.body) as unknown;
    if (!isRecord(body) || typeof body["model"] !== "string") return asItWas();
    const model = body["model"];
    const wanted = Math.max(2_048, Math.floor(options.contextTokensFor(model)));
    const sized = nativeBody(body, wanted);
    if (!sized) return asItWas();
    const contextTokens = await chooseContextTokens(
      fetchImplementation,
      url.origin,
      model,
      wanted,
      init.signal,
    );
    if (contextTokens === undefined) return asItWas();
    const chatUrl = new URL("/api/chat", url.origin);
    const nativePayload: Json = {
      ...sized,
      options: { ...(sized["options"] as Json), num_ctx: contextTokens },
    };
    const guardThinkingStall =
      options.disableThinkingStallRetry !== true &&
      thinkingStallTimeoutMs > 0 &&
      body["reasoning_effort"] !== "high" &&
      isOllamaQwen3ThinkingModel(model) &&
      sized["think"] !== false;

    if (!guardThinkingStall) {
      const response = await fetchImplementation(chatUrl, {
        ...init,
        body: JSON.stringify(nativePayload),
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return asItWas();
      }
      if (!response.ok) {
        const message = await readOllamaErrorMessage(response);
        return new Response(JSON.stringify({ error: { message } }), {
          headers: { "content-type": "application/json" },
          status: response.status,
        });
      }
      if (!response.body) return response;
      return new Response(asCompletionStream(response.body), {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    }

    const userSignal = init.signal;
    const attemptController = new AbortController();
    const forwardUserAbort = () => {
      attemptController.abort(
        userSignal?.reason ?? new Error("Local Ollama stream was cancelled."),
      );
    };
    if (userSignal) {
      if (userSignal.aborted) {
        forwardUserAbort();
      } else {
        userSignal.addEventListener("abort", forwardUserAbort, { once: true });
      }
    }
    const detachUserAbort = () => {
      userSignal?.removeEventListener("abort", forwardUserAbort);
    };
    let response: Response;
    try {
      response = await fetchImplementation(chatUrl, {
        ...init,
        body: JSON.stringify(nativePayload),
        signal: attemptController.signal,
      });
    } catch (error) {
      detachUserAbort();
      throw error;
    }
    if (response.status === 404) {
      detachUserAbort();
      await response.body?.cancel().catch(() => undefined);
      return asItWas();
    }
    if (!response.ok) {
      detachUserAbort();
      const message = await readOllamaErrorMessage(response);
      return new Response(JSON.stringify({ error: { message } }), {
        headers: { "content-type": "application/json" },
        status: response.status,
      });
    }
    if (!response.body) {
      detachUserAbort();
      return response;
    }
    return new Response(
      createThinkingStallGuardedStream({
        attemptController,
        chatUrl,
        fetchImplementation,
        forwardUserAbort,
        init,
        initialBody: response.body,
        nativePayload,
        thinkingStallTimeoutMs,
        userSignal,
      }),
      {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      },
    );
  };
}
