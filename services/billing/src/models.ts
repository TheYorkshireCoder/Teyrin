import type { PaidPlanIdV1, PlanModelIdV1 } from "@teyrin/licensing";

import type { SupplierPrice, SupplierRoute } from "./suppliers.js";

export type { ModelSupplier } from "./suppliers.js";

/**
 * The models included in a Teyrin paid plan or free starter tier.
 *
 * Each request sets aside a realistic reservation before dispatch and settles
 * the actual token cost against the winning supplier's price afterwards. What
 * people write is passed on and forgotten: only running totals are stored.
 */

/** Monthly wholesale allowance (micro-USD) per seat, by paid plan. */
export const ALLOWANCE_PER_SEAT_BY_PLAN: Readonly<
  Record<PaidPlanIdV1, number>
> = {
  business: 8_000_000,
  cloud_sync: 0,
  pro: 20_000_000,
  professional: 6_500_000,
};

export const FIVE_HOUR_MS = 5 * 60 * 60_000;
export const WEEK_MS = 7 * 24 * 60 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;

/** Rolling pacing limits protect subscribers and capacity from runaway loops. */
export const FIVE_HOUR_SHARE = 0.25;
export const WEEKLY_SHARE = 0.6;

/** Daily fair-use limits for free models (micro-USD and request counts). */
export const FREE_PASSES_PER_IP_PER_DAY = 3;
export const FREE_STARTER_DAILY_REQUESTS = 20;
export const FREE_STARTER_DAILY_BUDGET = 30_000;
export const FREE_IP_DAILY_REQUESTS = 30;
export const FREE_IP_DAILY_BUDGET = 50_000;
export const GLOBAL_FREE_DAILY_BUDGET = 2_000_000;
export const PAID_FREE_DAILY_REQUESTS = 40;
export const PAID_FREE_DAILY_BUDGET = 50_000;

/** Pending reservations expire automatically if a worker crashes mid-stream. */
export const RESERVATION_TTL_MS = 10 * 60_000;

const MAX_OUTPUT_TOKENS = 32_000;
/** Covers thinking and the answer together; daily budgets cap the spend. */
export const FREE_MAX_OUTPUT_TOKENS = 8_192;
export const MIN_PAID_OUTPUT_TOKENS = 256;
export const MIN_FREE_OUTPUT_TOKENS = 128;
const MAX_MESSAGES = 4_000;
/** Conservative estimate for prompt token validation and reservations. */
const RESERVED_BYTES_PER_TOKEN = 3;
/** Used when a reply is stopped before the supplier reports its size. */
const TYPICAL_BYTES_PER_TOKEN = 4;
const TOKENS_PER_IMAGE = 4_000;

export interface HostedModel {
  readonly free: boolean;
  readonly images: boolean;
  readonly maxContextTokens: number;
  readonly routes: readonly SupplierRoute[];
}

/**
 * Zero-retention supplier routes in default preference order (configured by
 * MODEL_SUPPLIERS in wrangler.toml).
 *
 * Prices are USD per million tokens (also micro-USD per token). An id stays
 * here for as long as a released app can ask for it; point it at a newer model
 * when its own is withdrawn.
 */
const HOSTED_MODELS: Readonly<Record<PlanModelIdV1, HostedModel>> = {
  "deepseek-v4.1-flash": {
    free: false,
    images: true,
    maxContextTokens: 1_000_000,
    routes: [
      {
        price: { cached: 0.003, input: 0.15, output: 0.6 },
        supplier: "fireworks",
        upstream: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      },
      {
        price: { cached: 0.003, input: 0.098, output: 0.294 },
        supplier: "deepinfra",
        upstream: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
      },
      {
        price: { cached: 0.006, input: 0.3, output: 1.2 },
        supplier: "cloudflare",
        upstream: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      },
    ],
  },
  "glm-5.3": {
    free: false,
    images: false,
    maxContextTokens: 1_000_000,
    routes: [
      {
        price: { cached: 0.26, input: 1.4, output: 4.4 },
        supplier: "fireworks",
        upstream: "accounts/fireworks/models/glm-5p3",
      },
      {
        price: { cached: 0.125, input: 0.563, output: 2.5 },
        supplier: "deepinfra",
        upstream: "zai-org/GLM-5.3",
      },
      {
        price: { cached: 0.26, input: 1.4, output: 4.4 },
        supplier: "cloudflare",
        upstream: "@cf/zai-org/glm-5.3",
      },
    ],
  },
  "kimi-k3.1-pro": {
    free: false,
    images: true,
    maxContextTokens: 1_000_000,
    routes: [
      {
        price: { cached: 0.2, input: 2.0, output: 10.0 },
        supplier: "fireworks",
        upstream: "accounts/fireworks/models/kimi-k3p1-pro",
      },
      {
        price: { cached: 0.19, input: 1.9, output: 9.5 },
        supplier: "deepinfra",
        upstream: "moonshotai/Kimi-K3.1-Pro",
      },
    ],
  },
  "nemotron-3.5-lightning-free": {
    free: true,
    images: false,
    maxContextTokens: 262_000,
    routes: [
      {
        price: { cached: 0.01, input: 0.05, output: 0.2 },
        supplier: "fireworks",
        upstream: "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b",
      },
      {
        price: { cached: 0.03, input: 0.06, output: 0.16 },
        supplier: "deepinfra",
        upstream: "nvidia/NVIDIA-Nemotron-3.5-Lightning",
      },
    ],
  },
};

export function routesForModel(id: PlanModelIdV1): readonly SupplierRoute[] {
  return HOSTED_MODELS[id].routes;
}

export interface PreparedModelRequest {
  readonly images: number;
  readonly input: Record<string, unknown>;
  readonly maxOutput: number;
  readonly model: HostedModel;
  readonly modelId: PlanModelIdV1;
  readonly promptBytes: number;
  /** Keeps one chat on one machine, where its start is already cached. */
  readonly session: string;
}

export interface PrepareModelError {
  readonly code: "bad_request" | "request_too_large";
  readonly message: string;
}

/** Everything else a client sends is dropped, so it can't change the bill. */
const PASSED_ON = [
  "parallel_tool_calls",
  "response_format",
  "seed",
  "stop",
  "temperature",
  "tool_choice",
  "top_p",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function estimateInputCost(
  request: Pick<PreparedModelRequest, "images" | "promptBytes">,
  price: SupplierPrice,
): number {
  return Math.ceil(
    (request.promptBytes / RESERVED_BYTES_PER_TOKEN +
      request.images * TOKENS_PER_IMAGE) *
      price.input,
  );
}

export function estimateReserve(
  request: Pick<PreparedModelRequest, "images" | "maxOutput" | "promptBytes">,
  price: SupplierPrice,
): number {
  return Math.ceil(
    (request.promptBytes / RESERVED_BYTES_PER_TOKEN +
      request.images * TOKENS_PER_IMAGE) *
      price.input +
      request.maxOutput * price.output,
  );
}

/**
 * Computes the largest output token cap that fits inside `budgetMicroUsd`
 * alongside the estimated input cost, or undefined if below `minOutputTokens`.
 */
export function fitMaxOutputTokens(
  request: Pick<PreparedModelRequest, "images" | "maxOutput" | "promptBytes">,
  price: SupplierPrice,
  budgetMicroUsd: number,
  minOutputTokens: number,
): number | undefined {
  if (price.output <= 0) return request.maxOutput;
  const remaining = budgetMicroUsd - estimateInputCost(request, price);
  let fitted = Math.min(
    request.maxOutput,
    Math.floor(remaining / price.output),
  );
  while (
    fitted >= minOutputTokens &&
    estimateReserve({ ...request, maxOutput: fitted }, price) > budgetMicroUsd
  ) {
    fitted -= 1;
  }
  return fitted >= minOutputTokens ? fitted : undefined;
}

/** Returns why the request can't be used, in words a person can act on. */
export function prepareModelRequest(
  body: Record<string, unknown>,
): PreparedModelRequest | PrepareModelError {
  const id = body["model"];
  const model =
    typeof id === "string" && Object.hasOwn(HOSTED_MODELS, id)
      ? HOSTED_MODELS[id as PlanModelIdV1]
      : undefined;
  if (!model) {
    return {
      code: "bad_request",
      message: "That model is not included in the plan.",
    };
  }

  const { messages, tools } = body;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_MESSAGES ||
    !messages.every(isRecord) ||
    (tools !== undefined && (!Array.isArray(tools) || !tools.every(isRecord)))
  ) {
    return { code: "bad_request", message: "The request is not valid." };
  }

  let images = 0;
  let imageBytes = 0;
  for (const message of messages) {
    const role = message["role"];
    if (
      role === "tool" &&
      (typeof message["tool_call_id"] !== "string" ||
        message["tool_call_id"].trim().length === 0)
    ) {
      return { code: "bad_request", message: "The request is not valid." };
    }
    if (
      message["tool_calls"] !== undefined &&
      (!Array.isArray(message["tool_calls"]) ||
        !message["tool_calls"].every(isRecord))
    ) {
      return { code: "bad_request", message: "The request is not valid." };
    }
    const { content } = message;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!isRecord(part)) {
        return { code: "bad_request", message: "The request is not valid." };
      }
      if (part["type"] === "text") continue;
      const image = part["image_url"];
      const url = isRecord(image) ? image["url"] : undefined;
      // Only pictures sent with the request: nothing is fetched for a client.
      if (
        part["type"] !== "image_url" ||
        typeof url !== "string" ||
        !/^data:image\/(?:gif|jpeg|png|webp);base64,[A-Za-z0-9+/][A-Za-z0-9+/=\s]*$/iu.test(
          url,
        )
      ) {
        return { code: "bad_request", message: "The request is not valid." };
      }
      images += 1;
      imageBytes += url.length;
    }
  }
  if (images > 0 && !model.images) {
    return {
      code: "bad_request",
      message: "This model can't read pictures.",
    };
  }

  const maxOutputCeiling = model.free
    ? FREE_MAX_OUTPUT_TOKENS
    : MAX_OUTPUT_TOKENS;
  const asked = body["max_completion_tokens"] ?? body["max_tokens"];
  const maxOutput =
    typeof asked === "number" && Number.isInteger(asked) && asked > 0
      ? Math.min(asked, maxOutputCeiling)
      : maxOutputCeiling;
  const effort = body["reasoning_effort"];
  const input: Record<string, unknown> = {
    max_completion_tokens: maxOutput,
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(effort === "low" || effort === "medium" || effort === "high"
      ? { reasoning_effort: effort }
      : {}),
    stream: true,
    stream_options: { include_usage: true },
  };
  for (const key of PASSED_ON) {
    // Suppliers refuse a tool choice when there are no tools.
    if (key.includes("tool") && !tools?.length) continue;
    if (body[key] !== undefined) input[key] = body[key];
  }
  const promptBytes =
    Buffer.byteLength(JSON.stringify(input), "utf8") - imageBytes;
  const estimatedPromptTokens =
    Math.ceil(promptBytes / RESERVED_BYTES_PER_TOKEN) +
    images * TOKENS_PER_IMAGE;
  if (estimatedPromptTokens > model.maxContextTokens) {
    return {
      code: "request_too_large",
      message: "This conversation is too long for the model.",
    };
  }
  const key = body["prompt_cache_key"];
  return {
    images,
    input,
    maxOutput,
    model,
    modelId: id as PlanModelIdV1,
    promptBytes,
    session: typeof key === "string" ? key.slice(0, 200) : "",
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Passes a streamed reply through unchanged and reports what it cost against
 * the winning supplier's price, once: when it ends, breaks, or the customer
 * presses Stop.
 */
export function meteredStream(
  source: ReadableStream<Uint8Array>,
  request: PreparedModelRequest,
  price: SupplierPrice,
  onCost: (cost: number) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let written = 0;
  let usage: Record<string, unknown> | undefined;
  let done = false;

  const readLine = (line: string): void => {
    if (!line.startsWith("data:")) return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(line.slice(5));
    } catch {
      return; // "[DONE]", or not ours to judge.
    }
    if (!isRecord(chunk)) return;
    if (isRecord(chunk["usage"])) usage = chunk["usage"];
    const choices = chunk["choices"];
    if (Array.isArray(choices) && isRecord(choices[0])) {
      const { delta } = choices[0] as { delta?: unknown };
      if (isRecord(delta)) {
        written += String(delta["content"] ?? "").length;
        written += String(
          delta["reasoning_content"] ?? delta["reasoning"] ?? "",
        ).length;
        if (delta["tool_calls"]) {
          written += JSON.stringify(delta["tool_calls"]).length;
        }
      }
    }
  };

  const finish = (): void => {
    if (done) return;
    done = true;
    let cost: number;
    if (usage) {
      const prompt = count(usage["prompt_tokens"]);
      const details = usage["prompt_tokens_details"];
      const cached = Math.min(
        prompt,
        isRecord(details) ? count(details["cached_tokens"]) : 0,
      );
      cost =
        (prompt - cached) * price.input +
        cached * price.cached +
        count(usage["completion_tokens"]) * price.output;
    } else {
      cost =
        (request.promptBytes / TYPICAL_BYTES_PER_TOKEN +
          request.images * TOKENS_PER_IMAGE) *
          price.input +
        (written / TYPICAL_BYTES_PER_TOKEN) * price.output;
    }
    onCost(Math.ceil(cost));
  };

  return new ReadableStream<Uint8Array>({
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          readLine(pending);
          finish();
          controller.close();
          return;
        }
        pending += decoder.decode(next.value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        lines.forEach(readLine);
        controller.enqueue(next.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
  });
}
