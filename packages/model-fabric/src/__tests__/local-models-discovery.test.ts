import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ToolCallStreamFilter,
  assertLoopbackHttpEndpoint,
  discoverLocalModels,
  inferLocalModelTier,
  parseAntigravityModelsOutput,
  parseModelParameterBillions,
  resolveExternalModelStoragePaths,
  resolveLoopbackMlxLmOrigin,
  resolveLoopbackOllamaOrigin,
  validateExternalStoragePath,
} from "../index.js";

test("parseModelParameterBillions and inferLocalModelTier classify open-weight, local, and CLI models dynamically", () => {
  assert.equal(parseModelParameterBillions("qwen3:8b"), 8);
  assert.equal(parseModelParameterBillions("gemma3:4b"), 4);
  assert.equal(parseModelParameterBillions("phi4:14b"), 14);
  assert.equal(parseModelParameterBillions("gemma4:26b"), 26);
  assert.equal(parseModelParameterBillions("qwen3:30b"), 30);
  assert.equal(parseModelParameterBillions("deepseek-r1:32b"), 32);
  assert.equal(parseModelParameterBillions("llama3.3:70b"), 70);
  assert.equal(parseModelParameterBillions("gpt-oss-120b-medium"), 120);
  assert.equal(parseModelParameterBillions("mixtral-8x7b-instruct"), 56);

  // <= 14B -> fast
  assert.equal(inferLocalModelTier("qwen3:8b"), "fast");
  assert.equal(inferLocalModelTier("gemma3:4b"), "fast");
  assert.equal(inferLocalModelTier("phi4:14b"), "fast");

  // 15B-49B -> strong
  assert.equal(inferLocalModelTier("gemma4:26b"), "strong");
  assert.equal(inferLocalModelTier("qwen3:30b"), "strong");
  assert.equal(inferLocalModelTier("deepseek-r1:32b"), "strong");

  // >= 50B -> flagship
  assert.equal(inferLocalModelTier("llama3.3:70b"), "flagship");
  assert.equal(inferLocalModelTier("gpt-oss-120b-medium"), "flagship");
  assert.equal(inferLocalModelTier("mixtral-8x7b-instruct"), "flagship");

  // Variant / effort cues when no parameter count is in the slug
  assert.equal(inferLocalModelTier("gemini-4-hydrogen-low"), "fast");
  assert.equal(inferLocalModelTier("gemini-4-hydrogen-high"), "fast");
  assert.equal(inferLocalModelTier("gemini-4-argon-high"), "flagship");
  assert.equal(inferLocalModelTier("gemini-4-neon-xhigh"), "flagship");
  assert.equal(inferLocalModelTier("claude-opus-5-5-high"), "flagship");
  assert.equal(inferLocalModelTier("future-vendor-model-low"), "fast");
  assert.equal(inferLocalModelTier("future-vendor-model-xhigh"), "flagship");
});

test("assertLoopbackHttpEndpoint and resolveLoopbackOllamaOrigin strictly block non-loopback hosts", () => {
  assert.equal(
    assertLoopbackHttpEndpoint("http://127.0.0.1:11434/api/tags").hostname,
    "127.0.0.1",
  );
  assert.equal(
    assertLoopbackHttpEndpoint("http://localhost:1234/v1/models").hostname,
    "localhost",
  );
  assert.throws(
    () => assertLoopbackHttpEndpoint("http://192.168.1.50:11434/api/tags"),
    /strictly limited to loopback/u,
  );
  assert.throws(
    () => assertLoopbackHttpEndpoint("http://10.0.0.8:11434/api/tags"),
    /strictly limited to loopback/u,
  );
  assert.throws(
    () => assertLoopbackHttpEndpoint("https://api.example.com/v1/models"),
    /strictly limited to loopback/u,
  );
  assert.throws(
    () =>
      assertLoopbackHttpEndpoint("http://user:pass@127.0.0.1:11434/api/tags"),
    /strictly limited to loopback/u,
  );

  // OLLAMA_HOST loopback resolution vs external rejection
  assert.equal(
    resolveLoopbackOllamaOrigin("127.0.0.1:11435"),
    "http://127.0.0.1:11435",
  );
  assert.equal(
    resolveLoopbackOllamaOrigin("http://localhost:11436"),
    "http://localhost:11436",
  );
  assert.equal(resolveLoopbackOllamaOrigin("192.168.1.10:11434"), undefined);
  assert.equal(
    resolveLoopbackOllamaOrigin("http://evil.example.com:11434"),
    undefined,
  );
  assert.equal(resolveLoopbackOllamaOrigin("0.0.0.0:11434"), undefined);
});

test("discoverLocalModels probes loopback servers, scans on-disk manifests/GGUFs, filters embeddings, and ignores non-loopback OLLAMA_HOST", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "teyrin-local-discovery-"));
  const ollamaManifests = join(tempRoot, "ollama-manifests");
  const lmStudioDir = join(tempRoot, "lmstudio-models");
  const janDir = join(tempRoot, "jan-models");
  const hfHubDir = join(tempRoot, "hf-hub");

  try {
    // 1. Create Ollama on-disk manifests (registry.ollama.ai/library/<model>/<tag>)
    mkdirSync(
      join(ollamaManifests, "registry.ollama.ai", "library", "gemma4"),
      { recursive: true },
    );
    writeFileSync(
      join(ollamaManifests, "registry.ollama.ai", "library", "gemma4", "26b"),
      "{}",
      "utf8",
    );
    mkdirSync(join(ollamaManifests, "registry.ollama.ai", "library", "qwen3"), {
      recursive: true,
    });
    writeFileSync(
      join(ollamaManifests, "registry.ollama.ai", "library", "qwen3", "30b"),
      "{}",
      "utf8",
    );
    // Embedding manifest must be ignored for chat routing
    mkdirSync(
      join(
        ollamaManifests,
        "registry.ollama.ai",
        "library",
        "nomic-embed-text",
      ),
      { recursive: true },
    );
    writeFileSync(
      join(
        ollamaManifests,
        "registry.ollama.ai",
        "library",
        "nomic-embed-text",
        "latest",
      ),
      "{}",
      "utf8",
    );

    // 2. Create LM Studio GGUF on disk
    mkdirSync(join(lmStudioDir, "bartowski", "Llama-3.3-70B-Instruct-GGUF"), {
      recursive: true,
    });
    writeFileSync(
      join(
        lmStudioDir,
        "bartowski",
        "Llama-3.3-70B-Instruct-GGUF",
        "Llama-3.3-70B-Instruct-Q4_K_M.gguf",
      ),
      "gguf-header-stub",
      "utf8",
    );

    // 3. Create Jan model folder on disk
    mkdirSync(join(janDir, "phi4-14b-instruct"), { recursive: true });

    // 4. Create Hugging Face Hub cache folder on disk
    mkdirSync(join(hfHubDir, "models--Qwen--Qwen3-8B-GGUF"), {
      recursive: true,
    });

    const requestedUrls: string[] = [];
    const result = await discoverLocalModels({
      diskRoots: {
        huggingface: [hfHubDir],
        jan: [janDir],
        "llama-cpp": [],
        "lm-studio": [lmStudioDir],
        ollama: [ollamaManifests],
      },
      // Evil non-loopback OLLAMA_HOST must be ignored, falling back to 127.0.0.1:11434
      env: { OLLAMA_HOST: "http://198.51.100.42:11434" },
      fetchImplementation: async (input) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(urlStr);
        if (urlStr === "http://127.0.0.1:11434/api/tags") {
          return new Response(
            JSON.stringify({
              models: [
                {
                  digest: "sha256:111",
                  modified_at: "2026-11-28T00:00:00Z",
                  name: "gemma4:26b",
                  size: 16_000_000_000,
                },
                {
                  digest: "sha256:222",
                  modified_at: "2026-11-28T00:00:00Z",
                  name: "nomic-embed-text:latest",
                  size: 274_000_000,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (urlStr === "http://127.0.0.1:1234/v1/models") {
          return new Response(
            JSON.stringify({
              data: [{ id: "qwen2.5-coder-7b-instruct" }],
            }),
            { status: 200 },
          );
        }
        throw new Error("Connection refused");
      },
      now: () => new Date("2026-11-28T11:45:00.000Z"),
    });

    // Verify all probes were strictly 127.0.0.1
    assert.ok(requestedUrls.every((u) => u.startsWith("http://127.0.0.1:")));
    assert.ok(
      !requestedUrls.some((u) => u.includes("198.51.100.42")),
      "non-loopback OLLAMA_HOST must never be probed",
    );

    const ollamaServer = result.servers.find((s) => s.id === "ollama")!;
    assert.equal(ollamaServer.running, true);
    assert.equal(ollamaServer.models.length, 1);
    assert.equal(ollamaServer.models[0]?.id, "gemma4:26b");
    assert.equal(ollamaServer.models[0]?.tier, "strong");
    assert.equal(ollamaServer.models[0]?.source, "server+disk");

    const lmStudioServer = result.servers.find((s) => s.id === "lm-studio")!;
    assert.equal(lmStudioServer.running, true);
    assert.equal(lmStudioServer.models[0]?.id, "qwen2.5-coder-7b-instruct");
    assert.equal(lmStudioServer.models[0]?.tier, "fast");

    const janServer = result.servers.find((s) => s.id === "jan")!;
    assert.equal(janServer.running, false);

    // On-disk models include qwen3:30b (Ollama disk), Llama-3.3-70B (LM Studio disk), phi4-14b (Jan disk), Qwen3-8B (HF Hub disk)
    const qwen30b = result.models.find((m) => m.id === "qwen3:30b");
    assert.ok(qwen30b);
    assert.equal(qwen30b.running, false);
    assert.equal(qwen30b.tier, "strong");
    assert.equal(qwen30b.parameterBillions, 30);

    const llama70b = result.models.find((m) =>
      m.id.includes("Llama-3.3-70B-Instruct-Q4_K_M"),
    );
    assert.ok(llama70b);
    assert.equal(llama70b.tier, "flagship");
    assert.equal(llama70b.parameterBillions, 70);

    const phi14b = result.models.find((m) => m.id === "phi4-14b-instruct");
    assert.ok(phi14b);
    assert.equal(phi14b.tier, "fast");

    const hfQwen8b = result.models.find((m) => m.id === "Qwen/Qwen3-8B-GGUF");
    assert.ok(hfQwen8b);
    assert.equal(hfQwen8b.tier, "fast");
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
});

test("parseAntigravityModelsOutput merges dynamic CLI models and infers tiers cleanly", () => {
  const sampleStdout = [
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-argon-high\tGemini 4 Argon (High)",
    "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
    "gemini-5-hydrogen-instant\tGemini 5 Hydrogen Instant",
    "gemini-5-argon-xhigh\tGemini 5 Argon (XHigh)",
    "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
  ].join("\n");

  const merged = parseAntigravityModelsOutput(sampleStdout);
  const g5Fast = merged.find((m) => m.id === "gemini-5-hydrogen-instant");
  assert.ok(g5Fast);
  assert.equal(g5Fast.tier, "fast");
  assert.equal(g5Fast.label, "Gemini 5 Hydrogen Instant");

  const g5Flagship = merged.find((m) => m.id === "gemini-5-argon-xhigh");
  assert.ok(g5Flagship);
  assert.equal(g5Flagship.tier, "flagship");

  const oss120b = merged.find((m) => m.id === "gpt-oss-120b-medium");
  assert.ok(oss120b);
  assert.equal(oss120b.tier, "flagship");
});

test("ToolCallStreamFilter suppresses tool call blocks even when the closing tag ends with } instead of >", () => {
  const filter = new ToolCallStreamFilter(
    "<teyrin_tool_call_8e6dad0e>",
    "</teyrin_tool_call_8e6dad0e>",
  );
  const out1 = filter.push("Checking forecast.\n<teyrin_tool_call_8e6dad0e>\n");
  const out2 = filter.push(
    '{"name":"weather.forecast","arguments":{"location":"Blackpool"}}\n</teyrin_tool_call_8e6dad0e}',
  );
  const out3 = filter.flushPending();
  const visible = `${out1}${out2}${out3}`;
  assert.ok(!visible.includes("teyrin_tool_call"));
  assert.equal(visible.trim(), "Checking forecast.");
});

test("resolveLoopbackMlxLmOrigin and MLX-LM server probe accept loopback overrides and reject remote hosts", async () => {
  assert.equal(
    resolveLoopbackMlxLmOrigin("127.0.0.1:8081"),
    "http://127.0.0.1:8081",
  );
  assert.equal(
    resolveLoopbackMlxLmOrigin("http://localhost:8090/v1/models"),
    "http://localhost:8090",
  );
  assert.equal(
    resolveLoopbackMlxLmOrigin("http://[::1]:8082"),
    "http://[::1]:8082",
  );
  assert.equal(resolveLoopbackMlxLmOrigin("192.168.1.44:8080"), undefined);
  assert.equal(
    resolveLoopbackMlxLmOrigin("https://mlx.evil.example/v1/models"),
    undefined,
  );
  assert.equal(resolveLoopbackMlxLmOrigin("0.0.0.0:8080"), undefined);

  const requestedUrls: string[] = [];
  const result = await discoverLocalModels({
    diskRoots: {
      huggingface: [],
      jan: [],
      "llama-cpp": [],
      "lm-studio": [],
      "mlx-lm": [],
      ollama: [],
    },
    env: {
      MLX_LM_HOST: "127.0.0.1:8085",
      // Non-loopback TEYRIN_MLX_LM_URL must be ignored in favor of loopback MLX_LM_HOST
      TEYRIN_MLX_LM_URL: "http://198.51.100.77:8080",
    },
    fetchImplementation: async (input) => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requestedUrls.push(urlStr);
      if (urlStr === "http://127.0.0.1:8085/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "mlx-community/Qwen2.5-Coder-14B-Instruct-4bit" },
              { id: "mlx-community/nomic-embed-text-v1.5" },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error("Connection refused");
    },
  });

  assert.ok(requestedUrls.includes("http://127.0.0.1:8085/v1/models"));
  assert.ok(
    !requestedUrls.some((u) => u.includes("198.51.100.77")),
    "non-loopback MLX-LM URL must never be probed",
  );

  const mlxServer = result.servers.find((s) => s.id === "mlx-lm");
  assert.ok(mlxServer);
  assert.equal(mlxServer.displayName, "MLX-LM");
  assert.equal(mlxServer.running, true);
  assert.equal(mlxServer.probeEndpoint, "http://127.0.0.1:8085/v1/models");
  assert.equal(
    mlxServer.chatCompletionsEndpoint,
    "http://127.0.0.1:8085/v1/chat/completions",
  );
  assert.match(
    mlxServer.startHint,
    /mlx_lm\.server --model <model> --port 8080/u,
  );
  assert.equal(mlxServer.models.length, 1);
  assert.equal(
    mlxServer.models[0]?.id,
    "mlx-community/Qwen2.5-Coder-14B-Instruct-4bit",
  );
  assert.equal(mlxServer.models[0]?.parameterBillions, 14);
  assert.equal(mlxServer.models[0]?.tier, "fast");
});

test("validateExternalStoragePath and resolveExternalModelStoragePaths enforce macOS/Windows boundaries, reject traversal/control/symlinks, and keep secrets internal", () => {
  // macOS external volume accepted
  const macValid = validateExternalStoragePath("/Volumes/TeyrinSSD/teyrin/", {
    platform: "darwin",
  });
  assert.equal(macValid.valid, true);
  assert.equal(macValid.kind, "external");
  assert.equal(macValid.normalizedPath, "/Volumes/TeyrinSSD/teyrin");
  assert.equal(macValid.volumeName, "TeyrinSSD");
  assert.equal(macValid.keepSecretsInternal, true);

  // macOS structured paths
  const macPaths = resolveExternalModelStoragePaths(
    "/Volumes/TeyrinSSD/teyrin",
    "darwin",
  );
  assert.equal(macPaths.modelsDir, "/Volumes/TeyrinSSD/teyrin/models");
  assert.equal(
    macPaths.ollamaModelsDir,
    "/Volumes/TeyrinSSD/teyrin/models/ollama",
  );
  assert.equal(
    macPaths.mlxCacheDir,
    "/Volumes/TeyrinSSD/teyrin/models/mlx-cache",
  );
  assert.equal(macPaths.reposDir, "/Volumes/TeyrinSSD/teyrin/repos");
  assert.equal(macPaths.keepSecretsInternal, true);
  assert.equal(macPaths.keepAppBundleInternal, true);

  // macOS internal paths rejected by default unless allowInternal is true
  const macInternal = validateExternalStoragePath("/Users/alice/teyrin", {
    platform: "darwin",
  });
  assert.equal(macInternal.valid, false);
  assert.equal(macInternal.kind, "internal");
  assert.equal(macInternal.keepSecretsInternal, true);

  const macBootVol = validateExternalStoragePath("/Volumes/Macintosh HD/data", {
    platform: "darwin",
  });
  assert.equal(macBootVol.valid, false);
  assert.equal(macBootVol.kind, "internal");

  // Windows non-system drive accepted; C:\ rejected as internal
  const winValid = validateExternalStoragePath("D:\\TeyrinData\\", {
    platform: "win32",
    systemDrive: "C:",
  });
  assert.equal(winValid.valid, true);
  assert.equal(winValid.kind, "external");
  assert.equal(winValid.normalizedPath, "D:\\TeyrinData");
  assert.equal(winValid.keepSecretsInternal, true);

  const winPaths = resolveExternalModelStoragePaths("D:\\TeyrinData", "win32", {
    systemDrive: "C:",
  });
  assert.equal(winPaths.modelsDir, "D:\\TeyrinData\\models");
  assert.equal(winPaths.ollamaModelsDir, "D:\\TeyrinData\\models\\ollama");
  assert.equal(winPaths.mlxCacheDir, "D:\\TeyrinData\\models\\mlx-cache");
  assert.equal(winPaths.reposDir, "D:\\TeyrinData\\repos");
  assert.equal(winPaths.keepSecretsInternal, true);

  const winInternal = validateExternalStoragePath("C:\\TeyrinData", {
    platform: "win32",
    systemDrive: "C:",
  });
  assert.equal(winInternal.valid, false);
  assert.equal(winInternal.kind, "internal");
  assert.equal(winInternal.keepSecretsInternal, true);

  // Path traversal, NUL/control chars, and UNC paths rejected
  assert.equal(
    validateExternalStoragePath("/Volumes/TeyrinSSD/../Users/alice", {
      platform: "darwin",
    }).valid,
    false,
  );
  assert.equal(
    validateExternalStoragePath("D:\\Teyrin\\..\\Windows", {
      platform: "win32",
      systemDrive: "C:",
    }).valid,
    false,
  );
  assert.equal(
    validateExternalStoragePath("/Volumes/TeyrinSSD/teyrin\0evil", {
      platform: "darwin",
    }).valid,
    false,
  );
  assert.equal(
    validateExternalStoragePath("\\\\fileserver\\share\\models", {
      platform: "win32",
      systemDrive: "C:",
    }).valid,
    false,
  );
  assert.throws(
    () =>
      resolveExternalModelStoragePaths("/Volumes/TeyrinSSD/../etc", "darwin"),
    /traversal/iu,
  );

  // Real symlink / junction escape on disk is rejected
  const tempRoot = mkdtempSync(join(tmpdir(), "teyrin-ext-symlink-"));
  const outsideTarget = join(tempRoot, "outside-secret");
  const fakeExternalRoot = join(tempRoot, "ext-root");
  const escapedLink = join(fakeExternalRoot, "escaped");
  try {
    mkdirSync(outsideTarget, { recursive: true });
    mkdirSync(fakeExternalRoot, { recursive: true });
    symlinkSync(
      outsideTarget,
      escapedLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    const escapedCheck = validateExternalStoragePath(escapedLink, {
      allowInternal: true,
    });
    assert.equal(escapedCheck.valid, false);
    assert.match(escapedCheck.reason ?? "", /symbolic links|junctions/iu);
    assert.equal(escapedCheck.keepSecretsInternal, true);
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
});

test("discoverLocalModels scans MLX models in Hugging Face cache and validated externalStorageRoot", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "teyrin-ext-discovery-"));
  const hfHubDir = join(tempRoot, "hf-hub");
  const externalRoot = join(tempRoot, "external-ssd");
  const extPaths = resolveExternalModelStoragePaths(
    externalRoot,
    process.platform,
    { allowInternal: true },
  );

  try {
    // 1. MLX model inside HuggingFace hub cache
    mkdirSync(join(hfHubDir, "models--mlx-community--Qwen3-8B-4bit"), {
      recursive: true,
    });

    // 2. External SSD Ollama manifest
    mkdirSync(
      join(
        extPaths.ollamaModelsDir,
        "manifests",
        "registry.ollama.ai",
        "library",
        "qwen2.5-coder",
      ),
      { recursive: true },
    );
    writeFileSync(
      join(
        extPaths.ollamaModelsDir,
        "manifests",
        "registry.ollama.ai",
        "library",
        "qwen2.5-coder",
        "14b",
      ),
      "{}",
      "utf8",
    );

    // 3. External SSD MLX cache (both HF-style hub folder and direct model folder)
    mkdirSync(
      join(
        extPaths.mlxCacheDir,
        "hub",
        "models--mlx-community--Llama-3.2-3B-Instruct-4bit",
      ),
      { recursive: true },
    );
    mkdirSync(
      join(
        extPaths.mlxCacheDir,
        "mlx-community",
        "DeepSeek-R1-Distill-Qwen-14B-4bit",
      ),
      { recursive: true },
    );
    writeFileSync(
      join(
        extPaths.mlxCacheDir,
        "mlx-community",
        "DeepSeek-R1-Distill-Qwen-14B-4bit",
        "config.json",
      ),
      "{}",
      "utf8",
    );
    writeFileSync(
      join(
        extPaths.mlxCacheDir,
        "mlx-community",
        "DeepSeek-R1-Distill-Qwen-14B-4bit",
        "model.safetensors",
      ),
      "weights-stub-bytes",
      "utf8",
    );

    const result = await discoverLocalModels({
      diskRoots: {
        huggingface: [hfHubDir],
        jan: [],
        "llama-cpp": [],
        "lm-studio": [],
        "mlx-lm": [],
        ollama: [],
      },
      externalStorageOptions: { allowInternal: true },
      externalStorageRoot: externalRoot,
      fetchImplementation: async () => {
        throw new Error("Connection refused");
      },
    });

    const hfMlx = result.models.find(
      (m) => m.id === "mlx-community/Qwen3-8B-4bit",
    );
    assert.ok(hfMlx, "HF mlx-community model must be discovered");
    assert.equal(hfMlx.serverId, "mlx-lm");
    assert.equal(hfMlx.serverDisplayName, "MLX-LM");
    assert.equal(hfMlx.parameterBillions, 8);
    assert.equal(hfMlx.tier, "fast");

    const extOllama = result.models.find((m) => m.id === "qwen2.5-coder:14b");
    assert.ok(extOllama, "external SSD Ollama manifest must be discovered");
    assert.equal(extOllama.serverId, "ollama");

    const extMlxHub = result.models.find(
      (m) => m.id === "mlx-community/Llama-3.2-3B-Instruct-4bit",
    );
    assert.ok(extMlxHub, "external SSD MLX hub cache model must be discovered");
    assert.equal(extMlxHub.serverId, "mlx-lm");

    const extMlxDirect = result.models.find(
      (m) => m.id === "mlx-community/DeepSeek-R1-Distill-Qwen-14B-4bit",
    );
    assert.ok(
      extMlxDirect,
      "external SSD direct MLX model folder must be discovered",
    );
    assert.equal(extMlxDirect.serverId, "mlx-lm");
    assert.ok((extMlxDirect.sizeBytes ?? 0) > 0);
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
});
