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

export interface OllamaChatFetchOptions {
  readonly fetchImplementation?: FetchImplementation;
  /** Room wanted for a model's whole chat, including its reply. */
  readonly contextTokensFor: (model: string) => number;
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

/** One line of `/api/chat` as the server-sent events of a completion. */
function toSseFrames(
  line: string,
  state: { calls: number; id: string },
): readonly string[] {
  const event = JSON.parse(line) as unknown;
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
    const response = await fetchImplementation(
      new URL("/api/chat", url.origin),
      {
        ...init,
        body: JSON.stringify({
          ...sized,
          options: { ...(sized["options"] as Json), num_ctx: contextTokens },
        }),
      },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return asItWas();
    }
    if (!response.ok) {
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
  };
}
