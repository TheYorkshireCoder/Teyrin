import assert from "node:assert/strict";
import test from "node:test";

import {
  estimateLocalContextBudgetV1,
  isLocalModelEligibleForComplexCodingV1,
} from "../src/main/local-model-budget.js";
import { selectDeterministicRoleRouteV1 } from "../src/main/auto-role-router.js";
import { classifyNaturalLanguageTaskV1 } from "../src/main/task-classifier.js";

test("port-8080 disambiguation and graceful non-Ollama unload work cleanly", async () => {
  const mf = await import("@teyrin/model-fabric");
  assert.equal(
    mf.classifyLoopbackPort8080Server({
      modelIds: ["mlx-community/Qwen2.5-Coder-7B-Instruct-4bit"],
      payload: {
        data: [{ id: "mlx-community/Qwen2.5-Coder-7B-Instruct-4bit" }],
      },
      serverHeader: "uvicorn",
    }),
    "mlx-lm",
  );
  assert.equal(
    mf.classifyLoopbackPort8080Server({
      modelIds: ["qwen2.5.gguf"],
      payload: { data: [{ id: "qwen2.5.gguf", owned_by: "llamacpp" }] },
      serverHeader: "llama.cpp",
    }),
    "llama-cpp",
  );
  assert.equal(
    mf.classifyLoopbackPort8080Server({
      modelIds: [],
      payload: { ok: true },
      serverHeader: "nginx",
    }),
    "unknown",
  );

  const nonOllama = await mf.unloadLocalModelGracefully({
    modelId: "local-model",
    serverId: "mlx-lm",
  });
  assert.equal(nonOllama.unloaded, false);
  assert.match(nonOllama.reason ?? "", /externally/iu);
});

test("local hardware context budget accounts for free memory and competing builds, and blocks small/non-tool local models on complex coding", () => {
  const relaxed = estimateLocalContextBudgetV1({
    modelSizeBytes: 6 * 1024 ** 3,
    profile: {
      arch: "arm64",
      freeMemoryBytes: 24 * 1024 ** 3,
      gpuVendor: "apple",
      hasDiscreteGpu: false,
      platform: "darwin",
      totalMemoryBytes: 36 * 1024 ** 3,
    },
  });
  const pressured = estimateLocalContextBudgetV1({
    modelSizeBytes: 6 * 1024 ** 3,
    profile: {
      arch: "arm64",
      competingHeavyProcessCount: 3,
      freeMemoryBytes: 12 * 1024 ** 3,
      gpuVendor: "apple",
      hasDiscreteGpu: false,
      platform: "darwin",
      totalMemoryBytes: 36 * 1024 ** 3,
    },
  });
  assert.ok(relaxed > pressured);
  // A 7.6 GB model on a 16 GB Mac has room for a real job, whatever is free.
  const mac16 = {
    arch: "arm64",
    freeMemoryBytes: 3 * 1024 ** 3,
    hasDiscreteGpu: false,
    platform: "darwin" as const,
    totalMemoryBytes: 16 * 1024 ** 3,
  };
  for (const freeMemoryBytes of [250 * 1024 ** 2, 9 * 1024 ** 3]) {
    assert.ok(
      estimateLocalContextBudgetV1({
        modelSizeBytes: 7_600_000_000,
        profile: { ...mac16, freeMemoryBytes },
      }) >= 16_384,
    );
  }
  // One that fills the memory still gets only the minimum.
  assert.equal(
    estimateLocalContextBudgetV1({
      modelSizeBytes: 12 * 1024 ** 3,
      profile: mac16,
    }),
    4_096,
  );
  assert.equal(
    isLocalModelEligibleForComplexCodingV1({
      parameterBillions: 7,
      supportsTools: true,
    }),
    false,
  );
  assert.equal(
    isLocalModelEligibleForComplexCodingV1({
      parameterBillions: 32,
      supportsTools: false,
    }),
    false,
  );
  assert.equal(
    isLocalModelEligibleForComplexCodingV1({
      parameterBillions: 32,
      supportsTools: true,
    }),
    true,
  );

  const classification = classifyNaturalLanguageTaskV1({
    explicitMode: "build",
    prompt:
      "Implement a multi-file TypeScript refactor in src/auth.ts and run unit tests.",
  });
  const choice = selectDeterministicRoleRouteV1({
    approach: "auto",
    availableModels: [
      {
        isLocal: true,
        model: "qwen3:8b",
        providerId: "ollama",
        tier: "fast",
      },
      {
        isLocal: false,
        model: "deepseek-flash",
        promptPerMillionTokens: 0.14,
        providerId: "deepseek",
        tier: "strong",
      },
    ],
    classification,
    preset: "balanced",
  });
  assert.equal(choice.selected?.model, "deepseek-flash");
});
