import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_BENCHMARK_MEMORY_CEILING_MB,
  LOCAL_INFERENCE_BENCHMARK_SCHEMA_VERSION,
  formatLocalInferenceBenchmarkMarkdown,
  resolveSafeLocalContextTokens,
  runLocalInferenceBenchmarkV1,
  supportsNativeToolCalling,
  unloadOllamaModel,
  type FetchImplementation,
} from "./index.js";

function createTimedSseResponse(options: {
  readonly advanceClock: (deltaMs: number) => void;
  readonly chunks: readonly string[];
  readonly completionTokens: number;
  readonly decodeMsPerChunk: number;
  readonly promptTokens: number;
  readonly ttftMs: number;
}): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index === 0) {
          options.advanceClock(options.ttftMs);
        }
        if (index < options.chunks.length) {
          if (index > 0) {
            options.advanceClock(options.decodeMsPerChunk);
          }
          const chunk = options.chunks[index]!;
          index += 1;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: chunk }, finish_reason: null }],
              })}\n\n`,
            ),
          );
          return;
        }
        options.advanceClock(options.decodeMsPerChunk);
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: {
                completion_tokens: options.completionTokens,
                prompt_tokens: options.promptTokens,
                total_tokens: options.promptTokens + options.completionTokens,
              },
            })}\n\ndata: [DONE]\n\n`,
          ),
        );
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("resolveSafeLocalContextTokens enforces measured defaults on 16GB/32GB hosts and pressure levels", () => {
  // 16GB Mac mini defaults (never blind 128K!)
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 8,
      totalMemoryGb: 16,
    }),
    16_384,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 14,
      totalMemoryGb: 16,
    }),
    16_384,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 26,
      totalMemoryGb: 16,
    }),
    8_192,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "warn",
      modelParameterBillions: 8,
      totalMemoryGb: 16,
    }),
    8_192,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "critical",
      modelParameterBillions: 8,
      totalMemoryGb: 16,
    }),
    4_096,
  );

  // Excessive 128K request is clamped safely on 16GB
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 8,
      requestedContextTokens: 128_000,
      totalMemoryGb: 16,
    }),
    16_384,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "warn",
      modelParameterBillions: 8,
      requestedContextTokens: 32_768,
      totalMemoryGb: 16,
    }),
    8_192,
  );
  // Smaller explicit request is respected
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 8,
      requestedContextTokens: 4_096,
      totalMemoryGb: 16,
    }),
    4_096,
  );

  // 32GB host allows larger defaults under normal pressure and steps down under warn/critical
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 14,
      totalMemoryGb: 32,
    }),
    32_768,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "warn",
      modelParameterBillions: 14,
      totalMemoryGb: 32,
    }),
    16_384,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "critical",
      modelParameterBillions: 14,
      totalMemoryGb: 32,
    }),
    4_096,
  );
  assert.equal(
    resolveSafeLocalContextTokens({
      memoryPressure: "normal",
      modelParameterBillions: 14,
      requestedContextTokens: 128_000,
      totalMemoryGb: 32,
    }),
    32_768,
  );

  // MLX-LM provider supports native tool calling
  assert.equal(
    supportsNativeToolCalling("mlx-lm", "mlx-community/Qwen3-8B-4bit"),
    true,
  );
});

test("unloadOllamaModel sends loopback POST /api/generate with keep_alive: 0 and rejects non-loopback hosts", async () => {
  const calls: { body?: string; method?: string; url: string }[] = [];
  const result = await unloadOllamaModel("qwen2.5-coder:14b", {
    baseUrl: "http://127.0.0.1:11434",
    fetchImplementation: async (input, init) => {
      calls.push({
        body: typeof init?.body === "string" ? init.body : undefined,
        method: init?.method,
        url: String(input),
      });
      return new Response(JSON.stringify({ done: true }), { status: 200 });
    },
  });

  assert.deepEqual(result, { unloaded: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://127.0.0.1:11434/api/generate");
  assert.equal(calls[0]?.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
    keep_alive: 0,
    model: "qwen2.5-coder:14b",
  });

  // HTTP error returns unloaded: false with reason
  const failed = await unloadOllamaModel("qwen2.5-coder:14b", {
    fetchImplementation: async () => new Response("error", { status: 500 }),
  });
  assert.equal(failed.unloaded, false);
  assert.match(failed.reason ?? "", /HTTP 500/u);

  // Empty model ID returns unloaded: false without calling fetch
  const empty = await unloadOllamaModel("   ");
  assert.equal(empty.unloaded, false);

  // Non-loopback host is strictly rejected
  await assert.rejects(
    () =>
      unloadOllamaModel("qwen2.5-coder:14b", {
        baseUrl: "http://192.168.1.50:11434",
      }),
    /loopback/iu,
  );
});

test("runLocalInferenceBenchmarkV1 measures cold/warm prompt cache speedup, KV-cache metadata, memory ceiling, and Markdown report", async () => {
  let clockMs = 0;
  const advanceClock = (deltaMs: number) => {
    clockMs += deltaMs;
  };
  let ollamaCall = 0;
  let mlxCall = 0;
  const unloadedModels: string[] = [];

  const fetchImplementation: FetchImplementation = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/generate")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        keep_alive?: number;
        model?: string;
      };
      if (payload.keep_alive === 0 && payload.model) {
        unloadedModels.push(payload.model);
      }
      return new Response(JSON.stringify({ done: true }), { status: 200 });
    }
    if (url.startsWith("http://127.0.0.1:11434")) {
      ollamaCall += 1;
      const isCold = ollamaCall === 1;
      return createTimedSseResponse({
        advanceClock,
        chunks: ["Safeguard ", "one ", "two."],
        completionTokens: 40,
        decodeMsPerChunk: 500, // 3 chunks -> 1500ms decode -> ~26.67 tok/s
        promptTokens: 512,
        ttftMs: isCold ? 1_200 : 400, // 3.0x cache speedup
      });
    }
    if (url.startsWith("http://127.0.0.1:8080")) {
      mlxCall += 1;
      const isCold = mlxCall === 1;
      return createTimedSseResponse({
        advanceClock,
        chunks: ["Fast ", "MLX ", "output."],
        completionTokens: 40,
        decodeMsPerChunk: 250, // 3 chunks -> 750ms decode -> ~53.33 tok/s
        promptTokens: 512,
        ttftMs: isCold ? 1_000 : 200, // 5.0x cache speedup
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const report = await runLocalInferenceBenchmarkV1({
    fetchImplementation,
    hardwareLabel: "Mac mini M4 16GB",
    now: () => new Date("2026-12-01T14:00:00.000Z"),
    nowMs: () => clockMs,
    realHardware: true,
    sampleMemoryMb: ({ backend, phase }) => {
      if (backend === "ollama") {
        return phase === "after_warm" ? 11_800 : 10_200;
      }
      return phase === "after_warm" ? 11_200 : 9_800;
    },
    targets: [
      {
        backend: "ollama",
        contextTokens: 16_384,
        kvCacheQuantization: "q8_0",
        model: "qwen2.5-coder:14b",
      },
      {
        backend: "mlx-lm",
        contextTokens: 16_384,
        kvCacheQuantization: "q4_0",
        model: "mlx-community/Qwen2.5-Coder-14B-Instruct-4bit",
      },
    ],
    unloadBetweenTargets: true,
  });

  assert.equal(report.schemaVersion, LOCAL_INFERENCE_BENCHMARK_SCHEMA_VERSION);
  assert.equal(report.memoryCeilingMb, DEFAULT_BENCHMARK_MEMORY_CEILING_MB);
  assert.equal(report.realHardware, true);
  assert.equal(report.recommendation, "prefer_mlx_lm");
  assert.deepEqual(unloadedModels, ["qwen2.5-coder:14b"]);

  const ollamaResult = report.results.find((r) => r.backend === "ollama")!;
  assert.equal(ollamaResult.status, "ok");
  assert.equal(ollamaResult.kvCacheQuantization, "q8_0");
  assert.equal(ollamaResult.cold?.ttftMs, 1_200);
  assert.equal(ollamaResult.warm?.ttftMs, 400);
  assert.equal(ollamaResult.promptCacheSpeedupRatio, 3);
  assert.equal(ollamaResult.peakMemoryMb, 11_800);
  assert.equal(ollamaResult.passedMemoryCeiling, true);

  const mlxResult = report.results.find((r) => r.backend === "mlx-lm")!;
  assert.equal(mlxResult.status, "ok");
  assert.equal(mlxResult.kvCacheQuantization, "q4_0");
  assert.equal(mlxResult.cold?.ttftMs, 1_000);
  assert.equal(mlxResult.warm?.ttftMs, 200);
  assert.equal(mlxResult.promptCacheSpeedupRatio, 5);
  assert.equal(mlxResult.peakMemoryMb, 11_200);
  assert.equal(mlxResult.passedMemoryCeiling, true);
  assert.ok(
    (mlxResult.warm?.decodeTokensPerSec ?? 0) >
      (ollamaResult.warm?.decodeTokensPerSec ?? 0),
  );

  const markdown = formatLocalInferenceBenchmarkMarkdown(report);
  assert.match(markdown, /# Local Inference Benchmark Report/u);
  assert.match(markdown, /`prefer_mlx_lm`/u);
  assert.match(markdown, /q8_0/u);
  assert.match(markdown, /q4_0/u);
  assert.match(markdown, /5\.00x/u);
  assert.match(markdown, /14336 MB/u);
});

test("runLocalInferenceBenchmarkV1 enforces realHardware gate, <= 14,336 MB memory ceiling, and loopback-only endpoints", async () => {
  let clockMs = 0;
  const advanceClock = (deltaMs: number) => {
    clockMs += deltaMs;
  };
  const mockFetch: FetchImplementation = async (input) => {
    const isMlx = String(input).includes(":8080");
    return createTimedSseResponse({
      advanceClock,
      chunks: ["ok"],
      completionTokens: 40,
      decodeMsPerChunk: isMlx ? 200 : 800,
      promptTokens: 256,
      ttftMs: isMlx ? 100 : 400,
    });
  };

  // 1. Default realHardware=false when fetchImplementation is injected -> inconclusive
  const syntheticReport = await runLocalInferenceBenchmarkV1({
    fetchImplementation: mockFetch,
    nowMs: () => clockMs,
    sampleMemoryMb: () => 10_000,
    targets: [
      { backend: "ollama", model: "qwen3:8b" },
      { backend: "mlx-lm", model: "mlx-community/Qwen3-8B-4bit" },
    ],
  });
  assert.equal(syntheticReport.realHardware, false);
  assert.equal(syntheticReport.recommendation, "inconclusive");

  // 2. Real hardware run where MLX-LM exceeds 14,336 MB ceiling -> keep_ollama
  const overCeilingReport = await runLocalInferenceBenchmarkV1({
    fetchImplementation: mockFetch,
    nowMs: () => clockMs,
    realHardware: true,
    sampleMemoryMb: ({ backend }) => (backend === "mlx-lm" ? 15_100 : 12_000),
    targets: [
      { backend: "ollama", model: "qwen3:14b" },
      { backend: "mlx-lm", model: "mlx-community/Qwen3-14B-4bit" },
    ],
  });
  assert.equal(overCeilingReport.recommendation, "keep_ollama");
  const mlxOver = overCeilingReport.results.find(
    (r) => r.backend === "mlx-lm",
  )!;
  assert.equal(mlxOver.passedMemoryCeiling, false);
  assert.match(overCeilingReport.recommendationReasons.join(" "), /14336 MB/u);

  // 3. Real hardware run without memory sampler -> inconclusive (cannot verify ceiling)
  const unmeasuredReport = await runLocalInferenceBenchmarkV1({
    fetchImplementation: mockFetch,
    nowMs: () => clockMs,
    realHardware: true,
    targets: [
      { backend: "ollama", model: "qwen3:8b" },
      { backend: "mlx-lm", model: "mlx-community/Qwen3-8B-4bit" },
    ],
  });
  assert.equal(unmeasuredReport.recommendation, "inconclusive");

  // 4. Non-loopback endpoint rejected before any network call
  await assert.rejects(
    () =>
      runLocalInferenceBenchmarkV1({
        fetchImplementation: mockFetch,
        targets: [
          {
            backend: "mlx-lm",
            endpoint: "http://198.51.100.12:8080/v1/chat/completions",
            model: "mlx-community/Qwen3-8B-4bit",
          },
        ],
      }),
    /loopback/iu,
  );
});
