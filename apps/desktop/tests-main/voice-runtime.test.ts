import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_VOICE_CONFIG_V1,
  DesktopVoiceRuntime,
  MAX_VOICE_WAV_BYTES,
  VOICE_CONFIG_FILENAME,
  findWhisperModel,
  stripMarkdownForSpeech,
  validateWavBuffer,
  type VoicePowerShellRunnerV1,
} from "../src/main/voice-runtime.js";
import { replyMayUseNaturalVoiceV1 } from "../src/main/spoken-reply-privacy.js";

function createTestWavBuffer(payloadBytes = 32): Buffer {
  const buffer = Buffer.alloc(44 + payloadBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + payloadBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(16_000, 24); // 16 kHz
  buffer.writeUInt32LE(32_000, 28); // Byte rate
  buffer.writeUInt16LE(2, 32); // Block align
  buffer.writeUInt16LE(16, 34); // 16-bit
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(payloadBytes, 40);
  return buffer;
}

test("stripMarkdownForSpeech strips code blocks, links, citations, bold, lists, and bounds length", () => {
  const input = [
    "# Weekly Summary",
    "",
    "Here is **important** news from [Teyrin Docs](https://example.com/docs/guide) [1, 2] and https://raw.example.org/secret?x=1.",
    "",
    "```typescript",
    "const secret = computeEverything();",
    "console.log(secret);",
    "```",
    "",
    "- [x] First _checked_ item with `inlineCode` [source: internal note]",
    "- Second *italic* item",
    "1. Numbered conclusion.",
  ].join("\n");

  const spoken = stripMarkdownForSpeech(input);
  assert.ok(spoken.includes("Weekly Summary"));
  assert.ok(spoken.includes("important news from Teyrin Docs"));
  assert.ok(spoken.toLowerCase().includes("code block omitted"));
  assert.ok(spoken.includes("First checked item with inlineCode"));
  assert.ok(spoken.includes("Second italic item"));
  assert.ok(spoken.includes("Numbered conclusion."));
  assert.equal(spoken.includes("```"), false);
  assert.equal(spoken.includes("computeEverything"), false);
  assert.equal(spoken.includes("https://"), false);
  assert.equal(spoken.includes("[1, 2]"), false);
  assert.equal(spoken.includes("[source:"), false);
  assert.equal(spoken.includes("**"), false);

  const longText = "This is a clear spoken sentence. ".repeat(200);
  const bounded = stripMarkdownForSpeech(longText, 120);
  assert.ok(bounded.length <= 120);
  assert.ok(bounded.length > 40);
});

test("validateWavBuffer accepts valid WAV, rejects corrupt headers, and enforces 15 MB ceiling", () => {
  const validWav = createTestWavBuffer(64);
  const ok = validateWavBuffer(validWav);
  assert.equal(ok.valid, true);
  assert.equal(ok.byteLength, validWav.byteLength);

  const empty = validateWavBuffer(Buffer.alloc(0));
  assert.equal(empty.valid, false);
  assert.match(empty.reason ?? "", /empty/i);

  const tiny = validateWavBuffer(Buffer.from("RIFF1234WAVE", "ascii"));
  assert.equal(tiny.valid, false);
  assert.match(tiny.reason ?? "", /too small/i);

  const corruptHeader = Buffer.alloc(64);
  corruptHeader.write("OggS", 0, "ascii");
  const badHeader = validateWavBuffer(corruptHeader);
  assert.equal(badHeader.valid, false);
  assert.match(badHeader.reason ?? "", /RIFF\/WAVE/i);

  const oversized = Buffer.alloc(MAX_VOICE_WAV_BYTES + 1);
  oversized.write("RIFF", 0, "ascii");
  oversized.write("WAVE", 8, "ascii");
  const tooLarge = validateWavBuffer(oversized);
  assert.equal(tooLarge.valid, false);
  assert.match(tooLarge.reason ?? "", /15 MB/i);
});

test("F01 privacy enforcement keeps restricted, localOnly, and non-opted-in confidential voice strictly on-device", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-voice-f01-"));
  let cloudFetchCalls = 0;
  let credentialLookups = 0;
  const capturedWavPaths: string[] = [];

  const mockFetch: typeof fetch = async () => {
    cloudFetchCalls += 1;
    throw new Error("Cloud API must never be called for restricted/localOnly!");
  };

  const mockPowerShell: VoicePowerShellRunnerV1 = async (_script, options) => {
    const wavPath = options.env?.["TEYRIN_VOICE_WAV"];
    assert.ok(wavPath, "Expected TEYRIN_VOICE_WAV environment variable");
    capturedWavPaths.push(wavPath);
    const bytes = await readFile(wavPath);
    assert.equal(bytes.subarray(0, 4).toString("ascii"), "RIFF");
    return { stdout: "Local private transcript", stderr: "" };
  };

  try {
    const runtime = await DesktopVoiceRuntime.create({
      userDataDir: tempDir,
      tempDir,
      platform: "win32",
      readProviderCredential: (provider) => {
        credentialLookups += 1;
        return provider === "openai"
          ? "sk-test-openai-secret-key"
          : "AIzaSyTestgeminiFixtureKeyKey1234";
      },
      fetchImpl: mockFetch,
      runPowerShell: mockPowerShell,
    });

    await runtime.updateConfig({
      sttEngine: "openai",
      ttsEngine: "openai",
      ttsVoice: "nova",
    });

    const wavBase64 = createTestWavBuffer().toString("base64");

    // 1. Restricted STT stays local and never touches credentials or cloud fetch.
    const restrictedStt = await runtime.transcribeAudio({
      audioBase64: wavBase64,
      sensitivity: "restricted",
      preferredEngine: "openai",
    });
    assert.equal(restrictedStt.engine, "local-windows");
    assert.equal(restrictedStt.localOnlyEnforced, true);
    assert.equal(restrictedStt.text, "Local private transcript");
    assert.equal(cloudFetchCalls, 0);
    assert.equal(credentialLookups, 0);

    // 2. localOnly STT stays local even when Gemini is explicitly requested.
    const localOnlyStt = await runtime.transcribeAudio({
      audioBase64: wavBase64,
      localOnly: true,
      preferredEngine: "gemini",
    });
    assert.equal(localOnlyStt.engine, "local-windows");
    assert.equal(localOnlyStt.localOnlyEnforced, true);
    assert.equal(cloudFetchCalls, 0);
    assert.equal(credentialLookups, 0);

    // 3. Confidential STT without cloud opt-in stays local.
    const confidentialStt = await runtime.transcribeAudio({
      audioBase64: wavBase64,
      sensitivity: "confidential",
      preferredEngine: "openai",
    });
    assert.equal(confidentialStt.engine, "local-windows");
    assert.equal(confidentialStt.localOnlyEnforced, true);
    assert.equal(cloudFetchCalls, 0);

    // 4. Restricted, localOnly, and non-opted-in confidential TTS force system TTS.
    for (const req of [
      { text: "Private **secret** note.", sensitivity: "restricted" as const },
      { text: "Incognito reply.", localOnly: true },
      {
        text: "Confidential brief.",
        sensitivity: "confidential" as const,
      },
    ]) {
      const tts = await runtime.synthesizeSpeech(req);
      assert.equal(tts.engine, "system");
      assert.equal(tts.localOnlyEnforced, true);
      assert.equal(cloudFetchCalls, 0);
    }

    // Verify every temporary WAV file created for local Windows STT was cleaned up.
    assert.equal(capturedWavPaths.length, 3);
    for (const wavPath of capturedWavPaths) {
      await assert.rejects(() => access(wavPath));
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("OpenAI STT and OpenAI TTS invoke expected endpoints with main-process key and return results", async () => {
  const requests: {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: unknown;
    readonly redirect: string | undefined;
  }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    requests.push({
      url,
      headers,
      body: init?.body,
      redirect: init?.redirect,
    });

    if (url.endsWith("/v1/audio/transcriptions")) {
      return new Response(JSON.stringify({ text: "Hello from Whisper!" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/audio/speech")) {
      const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01]);
      return new Response(mp3Bytes, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const runtime = await DesktopVoiceRuntime.create({
    platform: "win32",
    readProviderCredential: (provider) =>
      provider === "openai" ? "sk-live-test-key-123456" : null,
    fetchImpl: mockFetch,
  });

  await runtime.updateConfig({
    sttEngine: "openai",
    ttsEngine: "openai",
    ttsVoice: "shimmer",
    speechRate: 1.15,
  });

  const sttResult = await runtime.transcribeAudio({
    audioBase64: createTestWavBuffer().toString("base64"),
    sensitivity: "internal",
  });
  assert.equal(sttResult.engine, "openai");
  assert.equal(sttResult.text, "Hello from Whisper!");
  assert.equal(sttResult.localOnlyEnforced, false);

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]!.url,
    "https://api.openai.com/v1/audio/transcriptions",
  );
  assert.equal(
    requests[0]!.headers["authorization"],
    "Bearer sk-live-test-key-123456",
  );
  assert.equal(requests[0]!.redirect, "error");
  assert.ok(requests[0]!.body instanceof FormData);
  assert.equal((requests[0]!.body as FormData).get("model"), "whisper-1");

  const ttsResult = await runtime.synthesizeSpeech({
    text: "Check **this** out:\n```js\nconst a = 1;\n```\nDone.",
    sensitivity: "internal",
  });
  assert.equal(ttsResult.engine, "openai");
  if (ttsResult.engine === "openai") {
    assert.equal(ttsResult.mimeType, "audio/mpeg");
    assert.equal(ttsResult.voice, "shimmer");
    assert.equal(ttsResult.speechRate, 1.15);
    assert.equal(
      Buffer.from(ttsResult.audioBase64, "base64").toString("hex"),
      "494433030001",
    );
    assert.ok(
      ttsResult.spokenText.toLowerCase().includes("code block omitted"),
    );
  }

  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.url, "https://api.openai.com/v1/audio/speech");
  const ttsBody = JSON.parse(String(requests[1]!.body)) as Record<
    string,
    unknown
  >;
  assert.equal(ttsBody["model"], "tts-1");
  assert.equal(ttsBody["voice"], "shimmer");
  assert.equal(ttsBody["speed"], 1.15);
  assert.equal(ttsBody["response_format"], "mp3");
});

test("Gemini STT sends inline_data audio/wav with x-goog-api-key header and never puts key in URL", async () => {
  let capturedUrl = "";
  let capturedApiKeyHeader = "";
  let capturedBody = "";

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    capturedApiKeyHeader = headers.get("x-goog-api-key") ?? "";
    capturedBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: "Transcribed by Gemini." }],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const geminiFixtureKey = "AIzaSyGeminiFixtureKey987654";
  const runtime = await DesktopVoiceRuntime.create({
    platform: "win32",
    geminiModel: "gemini-2.5-flash",
    readProviderCredential: (provider) =>
      provider === "gemini" ? geminiFixtureKey : null,
    fetchImpl: mockFetch,
  });

  const wavBase64 = createTestWavBuffer().toString("base64");
  const result = await runtime.transcribeAudio({
    audioBase64: wavBase64,
    preferredEngine: "gemini",
  });

  assert.equal(result.engine, "gemini");
  assert.equal(result.text, "Transcribed by Gemini.");
  assert.equal(
    capturedUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(capturedUrl.includes(geminiFixtureKey), false);
  assert.equal(capturedApiKeyHeader, geminiFixtureKey);

  const parsedBody = JSON.parse(capturedBody) as {
    contents: Array<{
      parts: Array<{
        text?: string;
        inline_data?: { mime_type: string; data: string };
      }>;
    }>;
  };
  assert.equal(
    parsedBody.contents[0]?.parts[1]?.inline_data?.mime_type,
    "audio/wav",
  );
  assert.equal(parsedBody.contents[0]?.parts[1]?.inline_data?.data, wavBase64);
});

test("local-windows fallback cleans up temporary WAV even when PowerShell throws, and getStatus reports capabilities", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-voice-local-"));
  let failedTempPath = "";

  const mockPowerShell: VoicePowerShellRunnerV1 = async (script, options) => {
    if (options.env?.["TEYRIN_VOICE_WAV"]) {
      failedTempPath = options.env["TEYRIN_VOICE_WAV"];
      assert.equal(
        script.includes(failedTempPath),
        false,
        "WAV path must be passed via env var, never interpolated into script",
      );
      throw new Error("Recognizer unavailable");
    }
    return {
      stdout: JSON.stringify({
        sttAvailable: true,
        voices: ["Microsoft Zira Desktop", "Microsoft David Desktop"],
      }),
      stderr: "",
    };
  };

  try {
    const runtime = await DesktopVoiceRuntime.create({
      userDataDir: tempDir,
      tempDir,
      platform: "win32",
      readProviderCredential: () => null,
      runPowerShell: mockPowerShell,
    });

    const status = await runtime.getStatus();
    assert.equal(status.localWindowsSttAvailable, true);
    assert.equal(status.openAiConfigured, false);
    assert.equal(status.geminiConfigured, false);
    assert.deepEqual(status.systemTtsVoices, [
      "Microsoft Zira Desktop",
      "Microsoft David Desktop",
    ]);
    assert.equal(status.effectiveDefaultSttEngine, "local-windows");
    assert.equal(status.effectiveDefaultTtsEngine, "system");

    await assert.rejects(
      () =>
        runtime.transcribeAudio({
          audioBase64: createTestWavBuffer().toString("base64"),
        }),
      /Local Windows speech recognition failed/,
    );
    assert.ok(failedTempPath.length > 0);
    await assert.rejects(() => access(failedTempPath));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("voice configuration persists cleanly to <userData>/voice-config.json with zero secrets and clamps bounds", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-voice-cfg-"));
  try {
    const runtime = await DesktopVoiceRuntime.create({
      userDataDir: tempDir,
      readProviderCredential: () => "sk-must-never-be-saved-on-disk",
    });

    assert.deepEqual(runtime.getConfig(), DEFAULT_VOICE_CONFIG_V1);

    const updated = await runtime.updateConfig({
      sttEngine: "gemini",
      ttsEngine: "openai",
      ttsVoice: "alloy",
      speechRate: 4.5, // clamped to 2.0
      autoSpeakReplies: true,
      handsFreeContinuous: true,
      silenceTimeoutMs: 250, // clamped to 800
    });

    assert.equal(updated.sttEngine, "gemini");
    assert.equal(updated.ttsEngine, "openai");
    assert.equal(updated.ttsVoice, "alloy");
    assert.equal(updated.speechRate, 2.0);
    assert.equal(updated.autoSpeakReplies, true);
    assert.equal(updated.handsFreeContinuous, true);
    assert.equal(updated.silenceTimeoutMs, 800);

    // Rejects unknown fields cleanly.
    await assert.rejects(
      () =>
        runtime.updateConfig({
          apiKey: "sk-nope",
        } as unknown as Record<string, never>),
      /unsupported field/i,
    );

    const rawFile = await readFile(
      join(tempDir, VOICE_CONFIG_FILENAME),
      "utf8",
    );
    assert.equal(rawFile.includes("sk-must-never-be-saved-on-disk"), false);
    const parsed = JSON.parse(rawFile) as Record<string, unknown>;
    assert.equal(parsed["version"], 2);
    assert.equal(parsed["sttEngine"], "gemini");

    // Reloading from disk restores persisted config.
    const reloaded = await DesktopVoiceRuntime.create({ userDataDir: tempDir });
    assert.deepEqual(reloaded.getConfig(), updated);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("auto STT resolves OpenAI then Gemini, confidential opt-in allows confidential only, and errors redact secrets", async () => {
  const openAiKey = "sk-secret-openai-999999";
  const geminiKey = "AIzaSySecretGeminiKey888888";

  // 1. Confidential opt-in allows confidential cloud, but restricted STILL stays local.
  let cloudCalls = 0;
  const runtimeOptIn = await DesktopVoiceRuntime.create({
    platform: "win32",
    readProviderCredential: (provider) =>
      provider === "openai" ? openAiKey : geminiKey,
    allowConfidentialCloud: () => true,
    fetchImpl: async () => {
      cloudCalls += 1;
      return new Response(JSON.stringify({ text: "Opted-in cloud reply" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    runPowerShell: async () => ({
      stdout: "Local restricted text",
      stderr: "",
    }),
  });

  const confidentialAllowed = await runtimeOptIn.transcribeAudio({
    audioBase64: createTestWavBuffer().toString("base64"),
    sensitivity: "confidential",
  });
  assert.equal(confidentialAllowed.engine, "openai");
  assert.equal(confidentialAllowed.text, "Opted-in cloud reply");
  assert.equal(cloudCalls, 1);

  const restrictedStillLocal = await runtimeOptIn.transcribeAudio({
    audioBase64: createTestWavBuffer().toString("base64"),
    sensitivity: "restricted",
  });
  assert.equal(restrictedStillLocal.engine, "local-windows");
  assert.equal(restrictedStillLocal.localOnlyEnforced, true);
  assert.equal(cloudCalls, 1);

  // 2. Auto falls through to Gemini when only Gemini key is configured, and redacts keys on HTTP failure.
  const runtimeGeminiFail = await DesktopVoiceRuntime.create({
    platform: "win32",
    readProviderCredential: (provider) =>
      provider === "gemini" ? geminiKey : null,
    fetchImpl: async () =>
      new Response(`Unauthorized for x-goog-api-key: ${geminiKey}`, {
        status: 401,
      }),
  });

  await assert.rejects(
    () =>
      runtimeGeminiFail.transcribeAudio({
        audioBase64: createTestWavBuffer().toString("base64"),
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(geminiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    },
  );
});

test("Linux and Mac hear with whisper.cpp and its model, and say what is missing", async () => {
  const wav = createTestWavBuffer().toString("base64");
  for (const platform of ["linux", "darwin"] as const) {
    const ran: (readonly string[])[] = [];
    const runtime = (model: string | undefined, installed = true) =>
      new DesktopVoiceRuntime({
        fetchImpl: () => assert.fail("nothing is sent"),
        fileExists: (path: string) =>
          installed && path.endsWith("/whisper-cli"),
        findWhisperModel: () => model,
        platform,
        readCredential: async () => null,
        runMacCommand: async (_command: string, args: readonly string[]) => {
          ran.push(args);
          return { stderr: "", stdout: " Hello there. \n" };
        },
        userDataPath: tmpdir(),
      } as never);
    const heard = await runtime("/models/ggml-base.bin").transcribeAudio({
      audioBase64: wav,
      localOnly: true,
    });
    assert.equal(heard.text, "Hello there.");
    assert.equal(
      heard.engine,
      platform === "linux" ? "local-linux" : "local-macos",
    );
    assert.deepEqual(ran.at(-1)!.slice(0, 4), [
      "-m",
      "/models/ggml-base.bin",
      "-l",
      "auto",
    ]);
    await runtime("/models/ggml-base.en.bin").transcribeAudio({
      audioBase64: wav,
      localOnly: true,
    });
    assert.ok(!ran.at(-1)!.includes("-l"));
    for (const [missing, words] of [
      [runtime(undefined), /ggml-base\.bin/u],
      [runtime(undefined, false), /whisper/u],
    ] as const) {
      await assert.rejects(
        missing.transcribeAudio({ audioBase64: wav, localOnly: true }),
        words,
      );
    }
  }
});

test("the best whisper.cpp model is found, never Homebrew's test one", () => {
  const home = "/home/me";
  const cache = join(home, ".cache/whisper.cpp");
  const folders: Record<string, readonly string[]> = {
    [cache]: ["ggml-tiny.bin", "ggml-base.en.bin"],
    [join("/opt/homebrew", "share/whisper-cpp")]: [
      "for-tests-ggml-tiny.bin",
      "ggml-silero-v5.1.2.bin",
    ],
  };
  const list = (folder: string) => {
    if (!folders[folder]) throw new Error("ENOENT");
    return folders[folder];
  };
  const bin = join("/opt/homebrew", "bin/whisper-cli");
  assert.equal(
    findWhisperModel(bin, home, list),
    join(cache, "ggml-base.en.bin"),
  );
  assert.equal(findWhisperModel(bin, "/home/other", list), undefined);
});

const PLAN = {
  bearerToken: "plan-proof",
  serviceUrl: "https://plan.example",
};
const ENGLISH_REPLY =
  "The train leaves at nine and you will have time for breakfast before that.";

async function planRuntime(
  options: {
    readonly localeTag?: string;
    readonly plan?: typeof PLAN;
    readonly status?: number;
  } = {},
) {
  const calls: { body: Record<string, unknown>; url: string }[] = [];
  const runtime = await DesktopVoiceRuntime.create({
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      calls.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        url: String(url),
      });
      return new Response(new Uint8Array([73, 68, 51]), {
        status: options.status ?? 200,
      });
    }) as typeof fetch,
    getPlanAccess: async () => ("plan" in options ? options.plan : PLAN),
    localeTag: () => options.localeTag ?? "en-GB",
    platform: "linux",
  });
  return { calls, runtime };
}

test("a paid plan reads replies in the natural voice without any setting", async () => {
  const { calls, runtime } = await planRuntime();
  const result = await runtime.synthesizeSpeech({ text: ENGLISH_REPLY }, true);
  assert.equal(result.engine, "teyrin");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://plan.example/v1/audio/speech");
  assert.equal(calls[0]?.body["voice"], "bf_emma");

  const american = await planRuntime({ localeTag: "en-US" });
  await american.runtime.synthesizeSpeech({ text: ENGLISH_REPLY }, true);
  assert.equal(american.calls[0]?.body["voice"], "af_heart");
});

test("private, foreign or secret replies keep the computer's own voice", async () => {
  const { calls, runtime } = await planRuntime();
  const secret = `The key you asked for is ${"sk-" + "a1b2c3d4e5f6g7h8"} and it will work.`;
  for (const [request, allowed] of [
    [{ text: ENGLISH_REPLY }, false],
    [{ localOnly: true, text: ENGLISH_REPLY }, true],
    [{ sensitivity: "restricted", text: ENGLISH_REPLY }, true],
    [{ sensitivity: "confidential", text: ENGLISH_REPLY }, true],
    [
      { text: "Der Zug fährt um neun Uhr ab und du hast noch viel Zeit." },
      true,
    ],
    [{ text: "列車は九時に出発しますので、朝食の時間があります。" }, true],
    [{ text: secret }, true],
  ] as const) {
    const result = await runtime.synthesizeSpeech(request, allowed);
    assert.equal(result.engine, "system", JSON.stringify(request).slice(0, 80));
  }
  assert.equal(calls.length, 0);
});

test("without a plan, or when the service fails, the computer's voice speaks", async () => {
  const none = await planRuntime({ plan: undefined });
  assert.equal(
    (await none.runtime.synthesizeSpeech({ text: ENGLISH_REPLY }, true)).engine,
    "system",
  );
  assert.equal(none.calls.length, 0);
  const failing = await planRuntime({ status: 503 });
  assert.equal(
    (await failing.runtime.synthesizeSpeech({ text: ENGLISH_REPLY }, true))
      .engine,
    "system",
  );
  assert.equal(failing.calls.length, 1);
});

test("only a chat's newest answer from an online model may use the natural voice", () => {
  const run = (
    providerId: string,
    classification?: "confidential" | "internal",
  ) => ({
    citations: classification
      ? [{ classification, locator: "file", title: "File" }]
      : [],
    route: { displayName: "x", model: "x", providerId, reason: "x" },
  });
  const online = run("teyrin");
  assert.equal(replyMayUseNaturalVoiceV1({ id: "c", runs: [online] }), true);
  for (const view of [
    { id: "c", runs: [] },
    { id: "c", runs: [online, run("ollama")] },
    { id: "c", runs: [run("teyrin", "confidential")] },
    { id: "incog_1", runs: [online] },
    { id: "vault_1", runs: [online] },
    { googleWorkspaceIsolated: true, id: "c", runs: [online] },
    { id: "c", runs: [{ citations: [] }] },
  ]) {
    assert.equal(replyMayUseNaturalVoiceV1(view), false, JSON.stringify(view));
  }
});

test("a settings file from before the natural voice moves to automatic once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "teyrin-voice-"));
  const configPath = join(dir, "voice.json");
  await writeFile(
    configPath,
    JSON.stringify({
      autoSpeakReplies: false,
      speechRate: 1.2,
      ttsEngine: "system",
      version: 1,
    }),
  );
  const before = await DesktopVoiceRuntime.create({ configPath });
  assert.equal(before.getConfig().ttsEngine, "auto");
  assert.equal(before.getConfig().autoSpeakReplies, true);
  assert.equal(before.getConfig().speechRate, 1.2);
  await before.updateConfig({ autoSpeakReplies: false, ttsEngine: "system" });
  const after = await DesktopVoiceRuntime.create({ configPath });
  assert.equal(after.getConfig().ttsEngine, "system");
  assert.equal(after.getConfig().autoSpeakReplies, false);
});
