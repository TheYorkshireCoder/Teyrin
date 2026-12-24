import { performance } from "node:perf_hooks";

import { assertLoopbackHttpEndpoint } from "./local-models-discovery.js";
import { unloadOllamaModel } from "./ollama.js";
import {
  estimateTextTokens,
  type FetchImplementation,
} from "./openai-compatible.js";

export const LOCAL_INFERENCE_BENCHMARK_SCHEMA_VERSION =
  "local-inference-benchmark.v1" as const;

export const DEFAULT_BENCHMARK_MEMORY_CEILING_MB = 14_336;

export type LocalInferenceBackendIdV1 = "mlx-lm" | "ollama";

export type LocalInferenceKvCacheQuantizationV1 = "fp16" | "q4_0" | "q8_0";

export type LocalInferenceBenchmarkRecommendationV1 =
  "inconclusive" | "keep_ollama" | "prefer_mlx_lm";

export type LocalInferenceMemorySamplePhaseV1 =
  "after_cold" | "after_warm" | "before_cold" | "before_warm";

export interface LocalInferenceMemorySampleContextV1 {
  readonly backend: LocalInferenceBackendIdV1;
  readonly model: string;
  readonly phase: LocalInferenceMemorySamplePhaseV1;
}

export type LocalInferenceMemorySamplerV1 = (
  context: LocalInferenceMemorySampleContextV1,
) => Promise<number | undefined> | number | undefined;

export interface LocalInferenceBenchmarkTargetV1 {
  readonly backend: LocalInferenceBackendIdV1;
  readonly contextTokens?: number;
  readonly endpoint?: string;
  readonly kvCacheQuantization?: LocalInferenceKvCacheQuantizationV1;
  readonly model: string;
}

export interface LocalInferencePassMetricsV1 {
  readonly completionTokens: number;
  readonly decodeMs: number;
  readonly decodeTokensPerSec: number;
  readonly peakMemoryMb?: number;
  readonly promptTokens: number;
  readonly totalMs: number;
  readonly ttftMs: number;
}

export interface LocalInferenceBenchmarkResultV1 {
  readonly backend: LocalInferenceBackendIdV1;
  readonly cold?: LocalInferencePassMetricsV1;
  readonly contextTokens?: number;
  readonly endpoint: string;
  readonly error?: string;
  readonly kvCacheQuantization?: LocalInferenceKvCacheQuantizationV1;
  readonly model: string;
  readonly passedMemoryCeiling: boolean;
  readonly peakMemoryMb?: number;
  readonly promptCacheSpeedupRatio?: number;
  readonly status: "failed" | "ok";
  readonly warm?: LocalInferencePassMetricsV1;
}

export interface LocalInferenceBenchmarkReportV1 {
  readonly generatedAt: string;
  readonly hardwareLabel?: string;
  readonly memoryCeilingMb: number;
  readonly realHardware: boolean;
  readonly recommendation: LocalInferenceBenchmarkRecommendationV1;
  readonly recommendationReasons: readonly string[];
  readonly results: readonly LocalInferenceBenchmarkResultV1[];
  readonly schemaVersion: typeof LOCAL_INFERENCE_BENCHMARK_SCHEMA_VERSION;
}

export interface LocalInferenceBenchmarkOptionsV1 {
  readonly fetchImplementation?: FetchImplementation;
  readonly hardwareLabel?: string;
  readonly maxCompletionTokens?: number;
  readonly memoryCeilingMb?: number;
  readonly now?: () => Date;
  readonly nowMs?: () => number;
  readonly promptSuffixCold?: string;
  readonly promptSuffixWarm?: string;
  readonly realHardware?: boolean;
  readonly sampleMemoryMb?: LocalInferenceMemorySamplerV1;
  readonly sharedPrefixPrompt?: string;
  readonly signal?: AbortSignal;
  readonly targets: readonly LocalInferenceBenchmarkTargetV1[];
  readonly timeoutMs?: number;
  readonly unloadBetweenTargets?: boolean;
}

const DEFAULT_OLLAMA_CHAT_ENDPOINT =
  "http://127.0.0.1:11434/v1/chat/completions";
const DEFAULT_MLX_LM_CHAT_ENDPOINT =
  "http://127.0.0.1:8080/v1/chat/completions";
const DEFAULT_MAX_COMPLETION_TOKENS = 128;
const DEFAULT_BENCHMARK_TIMEOUT_MS = 120_000;

const DEFAULT_SHARED_PREFIX_PROMPT = [
  "You are Teyrin's local coding assistant running on a single-user workstation.",
  "Follow strict TypeScript conventions, keep diffs minimal, preserve security boundaries,",
  "and never invent file paths, APIs, or test results that were not observed directly.",
  "Reference context block for prompt-cache evaluation:",
  Array.from(
    { length: 24 },
    (_, index) =>
      `Module ${index + 1}: deterministic verification, loopback-only local inference, bounded memory budgets, and structured tool execution.`,
  ).join(" "),
].join("\n");

const DEFAULT_PROMPT_SUFFIX_COLD =
  "Summarize the top three safeguards required for local model execution in three concise bullet points.";

const DEFAULT_PROMPT_SUFFIX_WARM =
  "Using the same reference context, list three verification checks before marking a coding task complete.";

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function defaultEndpointForBackend(backend: LocalInferenceBackendIdV1): string {
  return backend === "ollama"
    ? DEFAULT_OLLAMA_CHAT_ENDPOINT
    : DEFAULT_MLX_LM_CHAT_ENDPOINT;
}

function finitePositiveOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function extractPeakMemory(
  samples: readonly (number | undefined)[],
): number | undefined {
  let peak: number | undefined;
  for (const sample of samples) {
    const valid = finitePositiveOrUndefined(sample);
    if (valid !== undefined && (peak === undefined || valid > peak)) {
      peak = round2(valid);
    }
  }
  return peak;
}

async function safeSampleMemory(
  sampler: LocalInferenceMemorySamplerV1 | undefined,
  context: LocalInferenceMemorySampleContextV1,
): Promise<number | undefined> {
  if (!sampler) return undefined;
  try {
    return finitePositiveOrUndefined(await sampler(context));
  } catch {
    return undefined;
  }
}

interface ParsedStreamOutcome {
  readonly completionTokens: number;
  readonly firstTokenMs?: number;
  readonly promptTokens: number;
  readonly text: string;
}

function extractTextFromOpenAiPayload(
  payload: Record<string, unknown>,
): string {
  const choices = payload["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first || typeof first !== "object") return "";
  const record = first as Record<string, unknown>;
  const delta = record["delta"];
  if (delta && typeof delta === "object") {
    const deltaRecord = delta as Record<string, unknown>;
    const content =
      typeof deltaRecord["content"] === "string" ? deltaRecord["content"] : "";
    const reasoning =
      typeof deltaRecord["reasoning_content"] === "string"
        ? deltaRecord["reasoning_content"]
        : typeof deltaRecord["reasoning"] === "string"
          ? deltaRecord["reasoning"]
          : "";
    return `${content}${reasoning}`;
  }
  const message = record["message"];
  if (message && typeof message === "object") {
    const messageRecord = message as Record<string, unknown>;
    if (typeof messageRecord["content"] === "string") {
      return messageRecord["content"];
    }
  }
  return "";
}

function extractTextFromOllamaPayload(
  payload: Record<string, unknown>,
): string {
  const message = payload["message"];
  if (message && typeof message === "object") {
    const content = (message as Record<string, unknown>)["content"];
    if (typeof content === "string") return content;
  }
  if (typeof payload["response"] === "string") {
    return payload["response"];
  }
  return "";
}

function extractUsageTokens(payload: Record<string, unknown>): {
  readonly completionTokens?: number;
  readonly promptTokens?: number;
} {
  const usage = payload["usage"];
  if (usage && typeof usage === "object") {
    const usageRecord = usage as Record<string, unknown>;
    const promptTokens = finitePositiveOrUndefined(
      usageRecord["prompt_tokens"],
    );
    const completionTokens = finitePositiveOrUndefined(
      usageRecord["completion_tokens"],
    );
    return {
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(promptTokens !== undefined ? { promptTokens } : {}),
    };
  }
  const promptTokens = finitePositiveOrUndefined(payload["prompt_eval_count"]);
  const completionTokens = finitePositiveOrUndefined(payload["eval_count"]);
  return {
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
  };
}

async function consumeInferenceResponse(
  response: Response,
  nowMs: () => number,
  fallbackPromptText: string,
): Promise<ParsedStreamOutcome> {
  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();
  const isJsonSinglePayload =
    contentType.includes("application/json") &&
    !contentType.includes("x-ndjson") &&
    !contentType.includes("ndjson");

  if (isJsonSinglePayload || !response.body) {
    const rawText = await response.text();
    const firstTokenMs = nowMs();
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const text =
        extractTextFromOpenAiPayload(parsed) ||
        extractTextFromOllamaPayload(parsed);
      const usage = extractUsageTokens(parsed);
      const completionTokens =
        usage.completionTokens ??
        (text.length > 0 ? Math.max(1, estimateTextTokens(text)) : 0);
      const promptTokens =
        usage.promptTokens ??
        Math.max(1, estimateTextTokens(fallbackPromptText));
      return {
        completionTokens,
        firstTokenMs,
        promptTokens,
        text,
      };
    } catch {
      return {
        completionTokens:
          rawText.length > 0 ? Math.max(1, estimateTextTokens(rawText)) : 0,
        firstTokenMs,
        promptTokens: Math.max(1, estimateTextTokens(fallbackPromptText)),
        text: rawText,
      };
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstTokenMs: number | undefined;
  let assembled = "";
  let reportedPromptTokens: number | undefined;
  let reportedCompletionTokens: number | undefined;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) return;
    const jsonCandidate = line.startsWith("data:")
      ? line.slice("data:".length).trim()
      : line;
    if (!jsonCandidate || jsonCandidate === "[DONE]") return;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(jsonCandidate) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const chunkText =
      extractTextFromOpenAiPayload(payload) ||
      extractTextFromOllamaPayload(payload);
    if (chunkText.length > 0) {
      if (firstTokenMs === undefined) {
        firstTokenMs = nowMs();
      }
      assembled += chunkText;
    }
    const usage = extractUsageTokens(payload);
    if (usage.promptTokens !== undefined) {
      reportedPromptTokens = usage.promptTokens;
    }
    if (usage.completionTokens !== undefined) {
      reportedCompletionTokens = usage.completionTokens;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const line of buffer.split(/\r?\n/u)) {
        processLine(line);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const completionTokens =
    reportedCompletionTokens ??
    (assembled.length > 0 ? Math.max(1, estimateTextTokens(assembled)) : 0);
  const promptTokens =
    reportedPromptTokens ?? Math.max(1, estimateTextTokens(fallbackPromptText));

  return {
    completionTokens,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    promptTokens,
    text: assembled,
  };
}

async function runSinglePass(options: {
  readonly fetchImplementation: FetchImplementation;
  readonly maxCompletionTokens: number;
  readonly nowMs: () => number;
  readonly passKind: "cold" | "warm";
  readonly sampleMemoryMb?: LocalInferenceMemorySamplerV1;
  readonly signal?: AbortSignal;
  readonly systemPrompt: string;
  readonly target: LocalInferenceBenchmarkTargetV1;
  readonly timeoutMs: number;
  readonly url: URL;
  readonly userPrompt: string;
}): Promise<LocalInferencePassMetricsV1> {
  const beforePhase: LocalInferenceMemorySamplePhaseV1 =
    options.passKind === "cold" ? "before_cold" : "before_warm";
  const afterPhase: LocalInferenceMemorySamplePhaseV1 =
    options.passKind === "cold" ? "after_cold" : "after_warm";

  const beforeMb = await safeSampleMemory(options.sampleMemoryMb, {
    backend: options.target.backend,
    model: options.target.model,
    phase: beforePhase,
  });

  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(
      options.signal?.reason ?? new Error("Local benchmark aborted."),
    );
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error("Local benchmark request timed out."));
  }, options.timeoutMs);

  const messages = [
    { content: options.systemPrompt, role: "system" },
    { content: options.userPrompt, role: "user" },
  ];
  const isOllamaNativeChat = options.url.pathname.endsWith("/api/chat");
  const requestBody = isOllamaNativeChat
    ? {
        messages,
        model: options.target.model,
        options: {
          num_predict: options.maxCompletionTokens,
          temperature: 0,
          ...(options.target.contextTokens !== undefined
            ? { num_ctx: options.target.contextTokens }
            : {}),
        },
        stream: true,
      }
    : {
        max_tokens: options.maxCompletionTokens,
        messages,
        model: options.target.model,
        stream: true,
        temperature: 0,
      };

  const startMs = options.nowMs();
  try {
    const response = await options.fetchImplementation(options.url, {
      body: JSON.stringify(requestBody),
      headers: {
        accept: "text/event-stream, application/json",
        "content-type": "application/json",
      },
      method: "POST",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(
        `${options.target.backend} returned HTTP ${response.status} during ${options.passKind} pass.`,
      );
    }

    const parsed = await consumeInferenceResponse(
      response,
      options.nowMs,
      `${options.systemPrompt}\n${options.userPrompt}`,
    );
    const endMs = options.nowMs();

    const afterMb = await safeSampleMemory(options.sampleMemoryMb, {
      backend: options.target.backend,
      model: options.target.model,
      phase: afterPhase,
    });

    const totalMs = Math.max(0.001, endMs - startMs);
    const ttftRaw =
      parsed.firstTokenMs !== undefined
        ? Math.max(0.001, parsed.firstTokenMs - startMs)
        : totalMs;
    const decodeRaw =
      parsed.firstTokenMs !== undefined && endMs > parsed.firstTokenMs
        ? endMs - parsed.firstTokenMs
        : totalMs;
    const decodeTokensPerSec =
      parsed.completionTokens > 0 && decodeRaw > 0
        ? round2((parsed.completionTokens / decodeRaw) * 1_000)
        : 0;
    const peakMemoryMb = extractPeakMemory([beforeMb, afterMb]);

    return {
      completionTokens: parsed.completionTokens,
      decodeMs: round2(decodeRaw),
      decodeTokensPerSec,
      ...(peakMemoryMb !== undefined ? { peakMemoryMb } : {}),
      promptTokens: parsed.promptTokens,
      totalMs: round2(totalMs),
      ttftMs: round2(ttftRaw),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

function selectBestBackendResult(
  results: readonly LocalInferenceBenchmarkResultV1[],
  backend: LocalInferenceBackendIdV1,
): LocalInferenceBenchmarkResultV1 | undefined {
  const okResults = results.filter(
    (entry) => entry.backend === backend && entry.status === "ok" && entry.warm,
  );
  if (okResults.length === 0) return undefined;
  return okResults.reduce((best, current) => {
    if (best.passedMemoryCeiling !== current.passedMemoryCeiling) {
      return current.passedMemoryCeiling ? current : best;
    }
    const bestTps = best.warm?.decodeTokensPerSec ?? 0;
    const currentTps = current.warm?.decodeTokensPerSec ?? 0;
    return currentTps > bestTps ? current : best;
  });
}

function evaluateBenchmarkRecommendation(options: {
  readonly memoryCeilingMb: number;
  readonly realHardware: boolean;
  readonly results: readonly LocalInferenceBenchmarkResultV1[];
}): {
  readonly reasons: readonly string[];
  readonly recommendation: LocalInferenceBenchmarkRecommendationV1;
} {
  const reasons: string[] = [];

  if (!options.realHardware) {
    reasons.push(
      "Benchmark did not execute on real local hardware; keep Ollama as default until real-hardware measurements are collected.",
    );
    return { reasons, recommendation: "inconclusive" };
  }

  const ollamaBest = selectBestBackendResult(options.results, "ollama");
  const mlxBest = selectBestBackendResult(options.results, "mlx-lm");

  if (!ollamaBest && !mlxBest) {
    reasons.push(
      "Neither Ollama nor MLX-LM completed a successful benchmark run.",
    );
    return { reasons, recommendation: "inconclusive" };
  }

  if (ollamaBest && !mlxBest) {
    reasons.push(
      "MLX-LM did not complete a successful benchmark run; keep Ollama as default.",
    );
    return { reasons, recommendation: "keep_ollama" };
  }

  if (!ollamaBest && mlxBest) {
    reasons.push(
      "Ollama baseline measurement is missing; cannot switch defaults without a head-to-head comparison.",
    );
    return { reasons, recommendation: "inconclusive" };
  }

  // Both succeeded.
  const ollama = ollamaBest!;
  const mlx = mlxBest!;

  if (mlx.peakMemoryMb === undefined) {
    reasons.push(
      `MLX-LM peak memory was not measured; cannot confirm the <= ${options.memoryCeilingMb} MB ceiling before switching defaults.`,
    );
    return { reasons, recommendation: "inconclusive" };
  }

  if (!mlx.passedMemoryCeiling || mlx.peakMemoryMb > options.memoryCeilingMb) {
    reasons.push(
      `MLX-LM peak memory (${mlx.peakMemoryMb} MB) exceeded the ${options.memoryCeilingMb} MB memory ceiling; keep Ollama as default.`,
    );
    return { reasons, recommendation: "keep_ollama" };
  }

  const ollamaWarmTps = ollama.warm!.decodeTokensPerSec;
  const mlxWarmTps = mlx.warm!.decodeTokensPerSec;
  const ollamaWarmTtft = ollama.warm!.ttftMs;
  const mlxWarmTtft = mlx.warm!.ttftMs;

  const fasterDecode =
    ollamaWarmTps > 0 ? mlxWarmTps >= ollamaWarmTps * 1.1 : mlxWarmTps > 0;
  const acceptableTtft = mlxWarmTtft <= ollamaWarmTtft * 1.15;
  const majorCacheTtftWin =
    mlxWarmTtft <= ollamaWarmTtft * 0.75 && mlxWarmTps >= ollamaWarmTps * 0.95;

  if ((fasterDecode && acceptableTtft) || majorCacheTtftWin) {
    reasons.push(
      `MLX-LM stayed within the ${options.memoryCeilingMb} MB ceiling (${mlx.peakMemoryMb} MB peak).`,
    );
    reasons.push(
      `MLX-LM outperformed Ollama (warm decode ${mlxWarmTps} vs ${ollamaWarmTps} tok/s; warm TTFT ${mlxWarmTtft} vs ${ollamaWarmTtft} ms).`,
    );
    return { reasons, recommendation: "prefer_mlx_lm" };
  }

  if (ollamaWarmTps >= mlxWarmTps && ollamaWarmTtft <= mlxWarmTtft * 1.1) {
    reasons.push(
      `Ollama matched or outperformed MLX-LM (warm decode ${ollamaWarmTps} vs ${mlxWarmTps} tok/s; warm TTFT ${ollamaWarmTtft} vs ${mlxWarmTtft} ms); keep Ollama as default.`,
    );
    return { reasons, recommendation: "keep_ollama" };
  }

  reasons.push(
    `Results between Ollama (${ollamaWarmTps} tok/s, ${ollamaWarmTtft} ms warm TTFT) and MLX-LM (${mlxWarmTps} tok/s, ${mlxWarmTtft} ms warm TTFT) showed a mixed tradeoff without a clear win.`,
  );
  return { reasons, recommendation: "inconclusive" };
}

/**
 * Benchmarks loopback Ollama and MLX-LM endpoints across a cold prompt pass
 * and a repeat-prefix warm pass to measure TTFT, prompt-cache speedup, decode
 * throughput (tokens/sec), KV-cache configuration, and peak memory against the
 * 16GB unified-memory ceiling (`<= 14,336 MB`).
 *
 * Strictly rejects any non-loopback endpoint before issuing network traffic.
 */
export async function runLocalInferenceBenchmarkV1(
  options: LocalInferenceBenchmarkOptionsV1,
): Promise<LocalInferenceBenchmarkReportV1> {
  if (!Array.isArray(options.targets) || options.targets.length === 0) {
    throw new TypeError(
      "runLocalInferenceBenchmarkV1 requires at least one benchmark target.",
    );
  }

  // Strictly validate every endpoint up front before making any requests.
  const validatedTargets = options.targets.map((target) => {
    const rawEndpoint =
      target.endpoint?.trim() || defaultEndpointForBackend(target.backend);
    const url = assertLoopbackHttpEndpoint(rawEndpoint);
    return {
      endpoint: url.toString(),
      target,
      url,
    };
  });

  const fetchImplementation = options.fetchImplementation ?? fetch;
  const nowMs = options.nowMs ?? (() => performance.now());
  const generatedAt = (options.now ? options.now() : new Date()).toISOString();
  const realHardware =
    options.realHardware ??
    (options.fetchImplementation === undefined && options.nowMs === undefined);
  const memoryCeilingMb =
    typeof options.memoryCeilingMb === "number" &&
    Number.isFinite(options.memoryCeilingMb) &&
    options.memoryCeilingMb > 0
      ? Math.round(options.memoryCeilingMb)
      : DEFAULT_BENCHMARK_MEMORY_CEILING_MB;
  const maxCompletionTokens =
    typeof options.maxCompletionTokens === "number" &&
    Number.isFinite(options.maxCompletionTokens) &&
    options.maxCompletionTokens > 0
      ? Math.round(options.maxCompletionTokens)
      : DEFAULT_MAX_COMPLETION_TOKENS;
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_BENCHMARK_TIMEOUT_MS;
  const systemPrompt =
    options.sharedPrefixPrompt ?? DEFAULT_SHARED_PREFIX_PROMPT;
  const promptSuffixCold =
    options.promptSuffixCold ?? DEFAULT_PROMPT_SUFFIX_COLD;
  const promptSuffixWarm =
    options.promptSuffixWarm ?? DEFAULT_PROMPT_SUFFIX_WARM;

  const results: LocalInferenceBenchmarkResultV1[] = [];

  for (const { endpoint, target, url } of validatedTargets) {
    try {
      const cold = await runSinglePass({
        fetchImplementation,
        maxCompletionTokens,
        nowMs,
        passKind: "cold",
        ...(options.sampleMemoryMb
          ? { sampleMemoryMb: options.sampleMemoryMb }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        systemPrompt,
        target,
        timeoutMs,
        url,
        userPrompt: promptSuffixCold,
      });

      const warm = await runSinglePass({
        fetchImplementation,
        maxCompletionTokens,
        nowMs,
        passKind: "warm",
        ...(options.sampleMemoryMb
          ? { sampleMemoryMb: options.sampleMemoryMb }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        systemPrompt,
        target,
        timeoutMs,
        url,
        userPrompt: promptSuffixWarm,
      });

      const peakMemoryMb = extractPeakMemory([
        cold.peakMemoryMb,
        warm.peakMemoryMb,
      ]);
      const passedMemoryCeiling =
        peakMemoryMb !== undefined && peakMemoryMb <= memoryCeilingMb;
      const promptCacheSpeedupRatio =
        cold.ttftMs > 0 && warm.ttftMs > 0
          ? round2(cold.ttftMs / warm.ttftMs)
          : undefined;

      results.push({
        backend: target.backend,
        cold,
        ...(target.contextTokens !== undefined
          ? { contextTokens: target.contextTokens }
          : {}),
        endpoint,
        ...(target.kvCacheQuantization !== undefined
          ? { kvCacheQuantization: target.kvCacheQuantization }
          : {}),
        model: target.model,
        passedMemoryCeiling,
        ...(peakMemoryMb !== undefined ? { peakMemoryMb } : {}),
        ...(promptCacheSpeedupRatio !== undefined
          ? { promptCacheSpeedupRatio }
          : {}),
        status: "ok",
        warm,
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : "Local benchmark pass failed.";
      results.push({
        backend: target.backend,
        ...(target.contextTokens !== undefined
          ? { contextTokens: target.contextTokens }
          : {}),
        endpoint,
        error: message,
        ...(target.kvCacheQuantization !== undefined
          ? { kvCacheQuantization: target.kvCacheQuantization }
          : {}),
        model: target.model,
        passedMemoryCeiling: false,
        status: "failed",
      });
    }

    if (options.unloadBetweenTargets && target.backend === "ollama") {
      await unloadOllamaModel(target.model, {
        baseUrl: url.origin,
        fetchImplementation,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  }

  const decision = evaluateBenchmarkRecommendation({
    memoryCeilingMb,
    realHardware,
    results,
  });

  return {
    generatedAt,
    ...(options.hardwareLabel ? { hardwareLabel: options.hardwareLabel } : {}),
    memoryCeilingMb,
    realHardware,
    recommendation: decision.recommendation,
    recommendationReasons: decision.reasons,
    results,
    schemaVersion: LOCAL_INFERENCE_BENCHMARK_SCHEMA_VERSION,
  };
}

/**
 * Formats a `LocalInferenceBenchmarkReportV1` into a concise Markdown report
 * suitable for `docs/reboot/EVAL_RESULTS.md` or owner review.
 */
export function formatLocalInferenceBenchmarkMarkdown(
  report: LocalInferenceBenchmarkReportV1,
): string {
  const lines: string[] = [
    "# Local Inference Benchmark Report (Ollama vs. MLX-LM)",
    "",
    `- **Schema:** \`${report.schemaVersion}\``,
    `- **Generated at:** ${report.generatedAt}`,
    ...(report.hardwareLabel
      ? [`- **Hardware:** ${report.hardwareLabel}`]
      : []),
    `- **Real hardware:** ${report.realHardware ? "yes" : "no"}`,
    `- **Memory ceiling:** ${report.memoryCeilingMb} MB`,
    `- **Recommendation:** \`${report.recommendation}\``,
    "",
    "| Backend | Model | Status | KV Cache | Context | Cold TTFT (ms) | Warm TTFT (ms) | Cache Speedup | Warm Decode (tok/s) | Peak RAM (MB) | Ceiling |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const entry of report.results) {
    const kv = entry.kvCacheQuantization ?? "default";
    const ctx =
      entry.contextTokens !== undefined
        ? String(entry.contextTokens)
        : "default";
    const coldTtft =
      entry.cold !== undefined ? entry.cold.ttftMs.toFixed(2) : "—";
    const warmTtft =
      entry.warm !== undefined ? entry.warm.ttftMs.toFixed(2) : "—";
    const speedup =
      entry.promptCacheSpeedupRatio !== undefined
        ? `${entry.promptCacheSpeedupRatio.toFixed(2)}x`
        : "—";
    const warmTps =
      entry.warm !== undefined ? entry.warm.decodeTokensPerSec.toFixed(2) : "—";
    const peakMb =
      entry.peakMemoryMb !== undefined ? entry.peakMemoryMb.toFixed(0) : "—";
    const ceiling =
      entry.status !== "ok"
        ? "fail"
        : entry.peakMemoryMb === undefined
          ? "unmeasured"
          : entry.passedMemoryCeiling
            ? "pass"
            : "exceeded";
    lines.push(
      `| ${entry.backend} | \`${entry.model}\` | ${entry.status} | ${kv} | ${ctx} | ${coldTtft} | ${warmTtft} | ${speedup} | ${warmTps} | ${peakMb} | ${ceiling} |`,
    );
  }

  lines.push("", "## Recommendation Rationale", "");
  for (const reason of report.recommendationReasons) {
    lines.push(`- ${reason}`);
  }

  const failures = report.results.filter(
    (entry) => entry.status === "failed" && entry.error,
  );
  if (failures.length > 0) {
    lines.push("", "## Errors", "");
    for (const failed of failures) {
      lines.push(
        `- \`${failed.backend}\` (\`${failed.model}\`): ${failed.error}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
