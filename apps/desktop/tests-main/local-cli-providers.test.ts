import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import {
  createBoundedProviderAdapter,
  createLocalCliAdapter,
  type LocalCliChildProcess,
  type LocalCliDetectionV1,
  type LocalCliProviderId,
} from "@teyrin/model-fabric";
import { createDuckDuckGoAdapter } from "@teyrin/research-fabric";

import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  createLocalCliProviderDefinition,
  isKnownFreeCliModel,
  LocalCliDetectorCache,
  openCodeModelCostClass,
  localCliDisplayNameFor,
  localCliModelsFor,
} from "../src/main/local-cli-providers.js";
import { withoutExa } from "./without-exa.js";

const scope = {
  tenantId: "tenant_local_cli",
  userId: "user_local_cli",
  workspaceId: "workspace_local_cli",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_local_cli",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_local_cli",
  scope,
  sessionId: "session_local_cli",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

class MockCliProcess extends EventEmitter implements LocalCliChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 99001;
  stdinText = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinText +=
        typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
  }

  kill(): boolean {
    return true;
  }
}

const SAMPLE_CLIS: readonly LocalCliDetectionV1[] = [
  {
    authStatus: "authenticated",
    command: "claude",
    displayName: "Claude (Claude Code CLI)",
    id: "claude-cli",
    installHint: "npm i -g @anthropic-ai/claude-code",
    installed: true,
    loginHint:
      "Run `claude` in a terminal to sign in with your Claude account.",
    version: "2.1.332 (Claude Code)",
  },
  {
    authStatus: "authenticated",
    command: "codex",
    displayName: "ChatGPT / Codex (Codex CLI)",
    id: "codex-cli",
    installHint: "npm i -g @openai/codex",
    installed: true,
    loginHint:
      "Run `codex` in a terminal to sign in with your ChatGPT account.",
    version: "codex-cli 0.172.0",
  },
  {
    authStatus: "authenticated",
    command: "agy",
    displayName: "Google Antigravity (AI Pro / Ultra CLI)",
    id: "antigravity-cli",
    installHint:
      "irm https://antigravity.google/cli/install.cmd -outfile install.cmd; .\\install.cmd; rm install.cmd",
    installed: true,
    loginHint:
      "Run `agy` in a terminal to sign in with your Google AI Pro / Ultra account.",
    version: "agy 1.4.0",
  },
  {
    command: "gemini",
    displayName: "Google Gemini (Gemini CLI)",
    id: "gemini-cli",
    installHint: "npm i -g @google/gemini-cli",
    installed: false,
    loginHint:
      "Run `gemini` in a terminal to sign in with your Google account.",
  },
];

async function collectChat(
  runtime: FounderDesktopRuntime,
  input: Parameters<FounderDesktopRuntime["streamChat"]>[0],
) {
  let text = "";
  let routedModel: string | undefined;
  let routedProvider: string | undefined;
  for await (const event of runtime.streamChat(input)) {
    if (event.type === "chat.delta") text += event.content;
    if (event.type === "chat.routed") {
      routedModel = event.route?.model;
      routedProvider = event.route?.profileId;
    }
  }
  return { routedModel, routedProvider, text };
}

test("LocalCliDetectorCache caches detections for TTL, serves stale-while-revalidate without blocking, and supports manual refresh", async () => {
  let nowMs = 1_000;
  let calls = 0;
  let resolveStaleRefresh: (() => void) | undefined;
  const cache = new LocalCliDetectorCache({
    detect: async () => {
      calls += 1;
      if (calls === 3) {
        // Simulate a slow CLI probe during stale background refresh.
        await new Promise<void>((resolve) => {
          resolveStaleRefresh = resolve;
        });
      }
      return SAMPLE_CLIS;
    },
    now: () => nowMs,
    ttlMs: 60_000,
  });

  const first = await cache.detect(false);
  const second = await cache.detect(false);
  assert.equal(calls, 1);
  assert.equal(first.length, 4);
  assert.equal(second.length, 4);

  // Manual refresh bypasses TTL and awaits fresh detection.
  await cache.detect(true);
  assert.equal(calls, 2);

  // Within TTL after refresh: still cached.
  nowMs += 30_000;
  await cache.detect(false);
  assert.equal(calls, 2);

  // Past TTL: returns cached value IMMEDIATELY (0ms block) while refreshing in background!
  nowMs += 31_000;
  const staleImmediate = await cache.detect(false);
  assert.equal(staleImmediate.length, 4);
  assert.equal(calls, 3);
  resolveStaleRefresh?.();
  await new Promise((r) => setTimeout(r, 10));
});

test("0.10.14 Finding 2: LocalCliDetectorCache keeps signed-in for 6h, retries signed-out/timeout after 1m, and preserves last good auth on timeout", async () => {
  let nowMs = 1_000;
  let phase: "signed_out" | "signed_in" | "timeout" = "signed_out";
  let detectCalls = 0;
  const makeEntry = (
    authStatus: "authenticated" | "unauthenticated" | "unknown",
  ) =>
    SAMPLE_CLIS.map((entry) =>
      entry.id === "antigravity-cli"
        ? { ...entry, authStatus, installed: true }
        : { ...entry, authStatus: "authenticated" as const, installed: true },
    );

  const cache = new LocalCliDetectorCache({
    detect: async () => {
      detectCalls += 1;
      if (phase === "signed_out") return makeEntry("unauthenticated");
      if (phase === "signed_in") return makeEntry("authenticated");
      return makeEntry("unknown");
    },
    failureTtlMs: 60_000,
    now: () => nowMs,
    ttlMs: 6 * 60 * 60_000,
  });

  // 1. Signed out initially -> cached only for 1 minute (NOT 6 hours)!
  const r1 = await cache.detect(false);
  assert.equal(
    r1.find((c) => c.id === "antigravity-cli")?.authStatus,
    "unauthenticated",
  );
  assert.equal(detectCalls, 1);

  // User signs in outside Teyrin -> after 61s, background refresh runs and picks up "authenticated"!
  phase = "signed_in";
  nowMs += 61_000;
  await cache.detect(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(detectCalls, 2);
  const r2 = await cache.detect(false);
  assert.equal(
    r2.find((c) => c.id === "antigravity-cli")?.authStatus,
    "authenticated",
  );

  // 2. Now all installed CLIs are authenticated -> stays cached for 5 hours without re-probing!
  nowMs += 5 * 60 * 60_000;
  await cache.detect(false);
  assert.equal(detectCalls, 2);

  // 3. Past 6 hours, probe times out ("unknown") -> keeps previous "authenticated" status and schedules 1-minute retry!
  phase = "timeout";
  nowMs += 2 * 60 * 60_000;
  await cache.detect(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(detectCalls, 3);
  const r3 = await cache.detect(false);
  assert.equal(
    r3.find((c) => c.id === "antigravity-cli")?.authStatus,
    "authenticated",
    "A timed-out check must preserve the last good signed-in status",
  );

  // Because it timed out, it retries again after 1 minute (not 6 hours)!
  phase = "signed_in";
  nowMs += 61_000;
  await cache.detect(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(detectCalls, 4);

  // 4. Finding 3 (0.10.15): uninstalled tools (installed: false) do NOT force 1-minute polling when installed tools are signed in!
  let partialCalls = 0;
  let partialNow = 1_000;
  const partialCache = new LocalCliDetectorCache({
    detect: async () => {
      partialCalls += 1;
      return SAMPLE_CLIS.map((entry) =>
        entry.id === "antigravity-cli"
          ? { ...entry, authStatus: "authenticated" as const, installed: true }
          : { ...entry, authStatus: "unavailable" as const, installed: false },
      );
    },
    failureTtlMs: 60_000,
    now: () => partialNow,
    ttlMs: 6 * 60 * 60_000,
  });
  await partialCache.detect(false);
  assert.equal(partialCalls, 1);
  // 5 hours later: still cached (0 background probes) even though 3 other CLIs are not installed!
  partialNow += 5 * 60 * 60_000;
  await partialCache.detect(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(partialCalls, 1);
});

test("FounderDesktopRuntime routes to claude-cli, codex-cli, and auto fallback without API keys and enforces confidential/restricted boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-local-cli-runtime-"));
  const cliCalls: {
    readonly providerId: LocalCliProviderId;
    readonly stdin: string;
  }[] = [];
  let apiCalls = 0;

  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async () => {
            apiCalls += 1;
            const lines = [
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      content: "Answered via OpenAI API key.",
                      role: "assistant",
                    },
                    finish_reason: null,
                  },
                ],
                model: "gpt-5.2",
              })}\n\n`,
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: "stop" }],
                model: "gpt-5.2",
              })}\n\n`,
              `data: ${JSON.stringify({
                choices: [],
                model: "gpt-5.2",
                usage: {
                  completion_tokens: 6,
                  prompt_tokens: 20,
                  total_tokens: 26,
                },
              })}\n\n`,
              "data: [DONE]\n\n",
            ];
            return new Response(lines.join(""), {
              headers: { "content-type": "text/event-stream" },
              status: 200,
            });
          },
          policy,
        }),
      createLocalCliAdapter: ({ policy, providerId }) =>
        createLocalCliAdapter({
          platform: "linux",
          policy,
          providerId,
          resolveCommand: async (command) => `/usr/local/bin/${command}`,
          spawnImplementation: () => {
            const child = new MockCliProcess();
            child.stdin.on("finish", () => {
              cliCalls.push({ providerId, stdin: child.stdinText });
              if (providerId === "claude-cli") {
                child.stdout.write(
                  JSON.stringify({
                    event: {
                      delta: {
                        text: "Reply from Claude CLI.",
                        type: "text_delta",
                      },
                      type: "content_block_delta",
                    },
                    type: "stream_event",
                  }) + "\n",
                );
                child.stdout.write(
                  JSON.stringify({
                    is_error: false,
                    result: "Reply from Claude CLI.",
                    type: "result",
                    usage: { input_tokens: 25, output_tokens: 6 },
                  }) + "\n",
                );
              } else if (providerId === "antigravity-cli") {
                child.stdout.write(
                  JSON.stringify({
                    content: "Reply from Antigravity CLI.",
                    delta: true,
                    role: "assistant",
                    type: "message",
                  }) + "\n",
                );
                child.stdout.write(
                  JSON.stringify({
                    response: "Reply from Antigravity CLI.",
                    stats: { input_tokens: 22, output_tokens: 6 },
                    type: "result",
                  }) + "\n",
                );
              } else {
                child.stdout.write(
                  JSON.stringify({
                    item: {
                      text: "Reply from Codex CLI.",
                      type: "agent_message",
                    },
                    type: "item.completed",
                  }) + "\n",
                );
                child.stdout.write(
                  JSON.stringify({
                    type: "turn.completed",
                    usage: { input_tokens: 20, output_tokens: 5 },
                  }) + "\n",
                );
              }
              child.stdout.end();
              child.emit("close", 0, null);
            });
            return child;
          },
        }),
      detectLocalClis: async () => SAMPLE_CLIS,
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    const detected = await runtime.listLocalClis(false);
    assert.equal(detected.filter((item) => item.installed).length, 3);

    // 1. Explicit claude-cli with zero API keys configured.
    const convClaude = runtime.reserveAttachmentConversation();
    const claudeResult = await collectChat(runtime, {
      conversationId: convClaude,
      prompt: "Hello Claude subscription!",
      routeId: "claude-cli",
    });
    assert.equal(claudeResult.routedProvider, "claude-cli");
    assert.equal(claudeResult.text, "Reply from Claude CLI.");

    // 2. Explicit codex-cli with zero API keys configured.
    const convCodex = runtime.reserveAttachmentConversation();
    const codexResult = await collectChat(runtime, {
      conversationId: convCodex,
      prompt: "Hello Codex subscription!",
      routeId: "codex-cli",
    });
    assert.equal(codexResult.routedProvider, "codex-cli");
    assert.equal(codexResult.text, "Reply from Codex CLI.");

    // 2b. Explicit antigravity-cli with zero API keys configured.
    const convAgy = runtime.reserveAttachmentConversation();
    const agyResult = await collectChat(runtime, {
      conversationId: convAgy,
      prompt: "Hello Antigravity subscription!",
      routeId: "antigravity-cli",
    });
    assert.equal(agyResult.routedProvider, "antigravity-cli");
    assert.equal(agyResult.text, "Reply from Antigravity CLI.");

    // 3. Auto routing falls back to detected local CLI when no API key is configured.
    const convAuto = runtime.reserveAttachmentConversation();
    const autoResult = await collectChat(runtime, {
      conversationId: convAuto,
      prompt: "Quick question via auto.",
      routeId: "auto",
    });
    assert.ok(
      autoResult.routedProvider === "claude-cli" ||
        autoResult.routedProvider === "codex-cli" ||
        autoResult.routedProvider === "antigravity-cli",
      `expected auto fallback to local CLI, got ${String(autoResult.routedProvider)}`,
    );
    assert.equal(apiCalls, 0);

    // 4. The owner can block a configured CLI from handling confidential data.
    assert.ok(runtime.getConfidentialCloudProviders().includes("claude-cli"));
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "claude-cli",
    });
    const convConfBlocked = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(runtime, {
        conversationId: convConfBlocked,
        prompt: "Confidential quarterly board figures.",
        routeId: "claude-cli",
        sensitivity: "confidential",
      }),
      /looks private|No approved provider route is configured|not eligible/u,
    );

    const optIn = await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "claude-cli",
    });
    assert.ok(optIn.allowedProviders.includes("claude-cli"));

    const convConfAllowed = runtime.reserveAttachmentConversation();
    const confResult = await collectChat(runtime, {
      conversationId: convConfAllowed,
      prompt: "Confidential quarterly board figures.",
      routeId: "claude-cli",
      sensitivity: "confidential",
    });
    assert.equal(confResult.text, "Reply from Claude CLI.");

    // 5. Restricted secrets stay strictly blocked even after confidential opt-in.
    const convRestricted = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(runtime, {
        conversationId: convRestricted,
        prompt: "Top secret token.",
        routeId: "claude-cli",
        sensitivity: "restricted",
      }),
      /No approved provider route is configured|not eligible/u,
    );

    // 6. Neutral Balanced Auto routing: with both $0 subscription CLIs and a
    // fast streaming API key configured (all unmeasured), Auto picks any
    // eligible healthy configured provider without hardcoded vendor/lane bias,
    // and explicit routeId: "openai" routes directly to the OpenAI API key.
    await runtime.configureProvider("openai", "sk-test-openai-key-1234567890");
    const convEverydayAuto = runtime.reserveAttachmentConversation();
    const everydayAutoResult = await collectChat(runtime, {
      conversationId: convEverydayAuto,
      prompt: "What is the capital of Spain?",
      routeId: "auto",
    });
    assert.ok(
      everydayAutoResult.routedProvider === "openai" ||
        everydayAutoResult.routedProvider === "claude-cli" ||
        everydayAutoResult.routedProvider === "codex-cli" ||
        everydayAutoResult.routedProvider === "antigravity-cli",
      `expected neutral Balanced Auto to pick an eligible configured provider, got ${String(everydayAutoResult.routedProvider)}`,
    );
    const apiCallsAfterAuto = apiCalls;

    const convHeavyAuto = runtime.reserveAttachmentConversation();
    const heavyAutoResult = await collectChat(runtime, {
      conversationId: convHeavyAuto,
      prompt:
        "Refactor the parser in src/parser.ts, fix the failing unit tests, and explain the root cause.",
      routeId: "auto",
    });
    assert.ok(
      heavyAutoResult.routedProvider === "claude-cli" ||
        heavyAutoResult.routedProvider === "codex-cli" ||
        heavyAutoResult.routedProvider === "antigravity-cli",
      `expected Two-Lane Balanced Auto to route heavy coding to subscription CLI, got ${String(heavyAutoResult.routedProvider)}`,
    );

    const convExplicitApi = runtime.reserveAttachmentConversation();
    const explicitApiResult = await collectChat(runtime, {
      conversationId: convExplicitApi,
      prompt: "Use my OpenAI API key explicitly.",
      routeId: "openai",
    });
    assert.equal(explicitApiResult.routedProvider, "openai");
    assert.equal(explicitApiResult.text, "Answered via OpenAI API key.");
    assert.equal(apiCalls, apiCallsAfterAuto + 1);
    assert.ok(cliCalls.length >= 6);
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("FounderDesktopRuntime supports explicit subscription model selection, custom CLI default persistence, Auto routing mode, and 3-minute failure cooldown failover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-sub-models-cooldown-"));
  let nowMs = 1_000_000;
  let failFirstAutoRoute = false;
  let cooledRoute:
    | {
        readonly model: string | undefined;
        readonly providerId: LocalCliProviderId;
      }
    | undefined;
  const spawnedCalls: {
    readonly args: readonly string[];
    readonly providerId: LocalCliProviderId;
  }[] = [];

  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    undefined,
    1,
    undefined,
    {
      createLocalCliAdapter: ({ policy, providerId }) =>
        createLocalCliAdapter({
          platform: "linux",
          policy,
          providerId,
          resolveCommand: async (command) => `/usr/local/bin/${command}`,
          spawnImplementation: (_command, args) => {
            spawnedCalls.push({ args: [...args], providerId });
            const child = new MockCliProcess();
            child.stdin.on("finish", () => {
              const modelIdx = args.indexOf("--model");
              const modelArg = modelIdx >= 0 ? args[modelIdx + 1] : undefined;
              if (failFirstAutoRoute) {
                if (!cooledRoute) {
                  cooledRoute = { model: modelArg, providerId };
                }
                if (
                  cooledRoute.providerId === providerId &&
                  cooledRoute.model === modelArg
                ) {
                  child.stderr.end("Error: temporary upstream 503 error");
                  child.stdout.end();
                  child.emit("close", 1, null);
                  return;
                }
              }
              if (providerId === "claude-cli") {
                child.stdout.write(
                  JSON.stringify({
                    is_error: false,
                    result: `Claude (${modelArg ?? "default"}) ok`,
                    type: "result",
                  }) + "\n",
                );
              } else if (providerId === "antigravity-cli") {
                child.stdout.write(
                  JSON.stringify({
                    response: `Antigravity (${modelArg ?? "default"}) ok`,
                    type: "result",
                  }) + "\n",
                );
              } else {
                child.stdout.write(
                  JSON.stringify({
                    item: {
                      text: `Codex (${modelArg ?? "default"}) ok`,
                      type: "agent_message",
                    },
                    type: "item.completed",
                  }) + "\n",
                );
              }
              child.stdout.end();
              child.emit("close", 0, null);
            });
            return child;
          },
        }),
      detectLocalClis: async () => SAMPLE_CLIS,
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      now: () => nowMs,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    // 1. Explicit routeId + modelId passes exact --model flag to CLI
    const convExplicit = runtime.reserveAttachmentConversation();
    const explicit = await collectChat(runtime, {
      conversationId: convExplicit,
      modelId: "gpt-5.6-sol",
      prompt: "Hello Codex Sol",
      routeId: "codex-cli",
    });
    assert.equal(explicit.routedProvider, "codex-cli");
    assert.equal(explicit.text, "Codex (gpt-5.6-sol) ok");
    const lastCodex = spawnedCalls.at(-1)!;
    assert.equal(lastCodex.providerId, "codex-cli");
    assert.ok(lastCodex.args.includes("--model"));
    assert.ok(lastCodex.args.includes("gpt-5.6-sol"));

    // 2. Setting a custom CLI default model persists and is accepted on subsequent turns
    const updatedClis = await runtime.setLocalCliDefaultModel({
      model: "claude-sonnet-4-6",
      providerId: "claude-cli",
    });
    const claudeEntry = updatedClis.find((cli) => cli.id === "claude-cli");
    assert.equal(claudeEntry?.configuredDefaultModel, "claude-sonnet-4-6");
    assert.ok(
      claudeEntry?.models?.some((m) => m.id === "claude-sonnet-4-6"),
      "custom slug must be included in models list",
    );
    await assert.rejects(
      runtime.setLocalCliDefaultModel({
        model: "--bad flag",
        providerId: "claude-cli",
      }),
      /invalid/u,
    );

    const convCustom = runtime.reserveAttachmentConversation();
    const customReply = await collectChat(runtime, {
      conversationId: convCustom,
      prompt: "Use my custom Claude default",
      routeId: "claude-cli",
    });
    assert.equal(customReply.text, "Claude (claude-sonnet-4-6) ok");

    // Reset default back to claude-cli-default
    await runtime.setLocalCliDefaultModel({
      model: "claude-cli-default",
      providerId: "claude-cli",
    });

    // 3. Auto routing mode switches & persists cleanly
    const modeState = await runtime.setAutoRoutingMode("best_quality");
    assert.equal(modeState.autoRoutingMode, "best_quality");
    assert.equal(runtime.getAutoRoutingMode(), "best_quality");
    await runtime.setAutoRoutingMode("balanced");

    // 4. 3-minute failure cooldown skips whichever primary route failed first
    failFirstAutoRoute = true;
    const convFailover1 = runtime.reserveAttachmentConversation();
    const failover1 = await collectChat(runtime, {
      conversationId: convFailover1,
      prompt: "What's the capital of Italy?",
      routeId: "auto",
    });
    assert.ok(cooledRoute, "expected primary Auto route to be attempted first");
    assert.ok(
      !(
        failover1.routedProvider === cooledRoute.providerId &&
        failover1.routedModel === cooledRoute.model
      ),
      `expected failover away from ${cooledRoute.providerId}::${cooledRoute.model ?? "default"}, got ${String(failover1.routedProvider)}::${String(failover1.routedModel)}`,
    );
    assert.ok(
      failover1.routedProvider === "claude-cli" ||
        failover1.routedProvider === "codex-cli" ||
        failover1.routedProvider === "antigravity-cli",
      `expected failover to another healthy CLI route, got ${String(failover1.routedProvider)}`,
    );
    const callsAfterFirst = spawnedCalls.length;

    // Second quick turn within 3 minutes must skip the cooled-down primary route immediately (0 failed attempts)
    const convFailover2 = runtime.reserveAttachmentConversation();
    let secondRouteReason = "";
    for await (const ev of runtime.streamChat({
      conversationId: convFailover2,
      prompt: "What's the capital of France?",
      routeId: "auto",
    })) {
      if (ev.type === "chat.routed") secondRouteReason = ev.route?.reason ?? "";
    }
    assert.equal(
      spawnedCalls.length - callsAfterFirst,
      1,
      "cooled-down route must be skipped without re-trying it",
    );
    const secondCall = spawnedCalls.at(-1);
    const secondModelIdx = secondCall?.args.indexOf("--model") ?? -1;
    const secondModelArg =
      secondModelIdx >= 0 ? secondCall?.args[secondModelIdx + 1] : undefined;
    assert.ok(
      !(
        secondCall?.providerId === cooledRoute.providerId &&
        secondModelArg === cooledRoute.model
      ),
      `the cooled-down ${cooledRoute.providerId}::${cooledRoute.model ?? "default"} route must not be tried`,
    );
    assert.match(secondRouteReason, /skipped recently failed route/u);

    // After 3 minutes pass, the cooled-down route recovers and is picked again
    failFirstAutoRoute = false;
    nowMs += 181_000;
    const convRecovered = runtime.reserveAttachmentConversation();
    const recovered = await collectChat(runtime, {
      conversationId: convRecovered,
      prompt: "What's the capital of Norway?",
      routeId: "auto",
    });
    assert.equal(recovered.routedProvider, cooledRoute.providerId);
    assert.match(recovered.text, / ok$/u);
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("FounderDesktopRuntime executes multi-round web.search tool calling on claude-cli without leaking <teyrin_tool_call> tags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-local-cli-tools-"));
  const roundPrompts: string[] = [];
  const searchQueries: string[] = [];

  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    undefined,
    1,
    undefined,
    {
      createDuckDuckGoAdapter: (_fetch, limits) =>
        createDuckDuckGoAdapter(
          withoutExa(async (_url, init) => {
            const body = String(init?.body ?? "");
            const params = new URLSearchParams(body);
            searchQueries.push(params.get("q") ?? body);
            return new Response(
              `<!doctype html><html><body>
              <div class="result results_links">
                <h2 class="result__title">
                  <a rel="nofollow" class="result__a" href="https://weather.metoffice.gov.uk/forecast/gcwfhhc2f">Leeds weather - Met Office</a>
                </h2>
                <div class="result__snippet">Leeds today: Partly cloudy, 12&deg;C high, 6&deg;C low, light westerly breeze.</div>
              </div>
            </body></html>`,
              {
                headers: { "content-type": "text/html; charset=utf-8" },
                status: 200,
              },
            );
          }),
          limits,
        ),
      createLocalCliAdapter: ({ policy, providerId }) =>
        createLocalCliAdapter({
          platform: "linux",
          policy,
          providerId,
          resolveCommand: async (command) => `/usr/local/bin/${command}`,
          spawnImplementation: () => {
            const child = new MockCliProcess();
            child.stdin.on("finish", () => {
              const round = roundPrompts.length + 1;
              roundPrompts.push(child.stdinText);
              if (round === 1) {
                const nonce = /<teyrin_tool_call_([a-f0-9]{8})>/u.exec(
                  child.stdinText,
                )?.[1];
                assert.ok(
                  nonce,
                  "expected per-round tool-call nonce in CLI prompt",
                );
                const parts = [
                  "<teyrin_to",
                  `ol_call_${nonce}>\n{"name":"web.search","arguments":{"query":"Leeds weather today"}}\n</teyrin_tool_call_${nonce}>`,
                ];
                for (const text of parts) {
                  child.stdout.write(
                    JSON.stringify({
                      event: {
                        delta: { text, type: "text_delta" },
                        type: "content_block_delta",
                      },
                      type: "stream_event",
                    }) + "\n",
                  );
                }
                child.stdout.write(
                  JSON.stringify({
                    is_error: false,
                    result: parts.join(""),
                    type: "result",
                    usage: { input_tokens: 120, output_tokens: 20 },
                  }) + "\n",
                );
              } else {
                const answer =
                  "Today in Leeds it is partly cloudy with a high of 12°C and a low of 6°C according to [Met Office](https://weather.metoffice.gov.uk/forecast/gcwfhhc2f).";
                child.stdout.write(
                  JSON.stringify({
                    event: {
                      delta: { text: answer, type: "text_delta" },
                      type: "content_block_delta",
                    },
                    type: "stream_event",
                  }) + "\n",
                );
                child.stdout.write(
                  JSON.stringify({
                    is_error: false,
                    result: answer,
                    type: "result",
                    usage: { input_tokens: 220, output_tokens: 28 },
                  }) + "\n",
                );
              }
              child.stdout.end();
              child.emit("close", 0, null);
            });
            return child;
          },
        }),
      detectLocalClis: async () => SAMPLE_CLIS,
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    const conversationId = runtime.reserveAttachmentConversation();
    const execution = runtime.prepareChatExecution({
      conversationId,
      prompt: "What's the weather outlook in Leeds this week?",
      routeId: "claude-cli",
    });
    let streamedText = "";
    let citationsCount = 0;
    const toolNames: string[] = [];

    for await (const event of runtime.streamChat(
      {
        conversationId,
        prompt: "What's the weather outlook in Leeds this week?",
        routeId: "claude-cli",
      },
      undefined,
      { execution },
    )) {
      if (event.type === "chat.delta") {
        streamedText += event.content;
      }
      if (event.type === "chat.tool_progress" && event.toolProgress?.toolName) {
        toolNames.push(event.toolProgress.toolName);
      }
      if (event.type === "chat.citation") {
        citationsCount += 1;
      }
    }

    assert.equal(roundPrompts.length, 2);
    assert.ok(roundPrompts[0]?.includes("- web.search:"));
    assert.ok(roundPrompts[1]?.includes("Partly cloudy, 12°C high"));
    assert.deepEqual(searchQueries, ["Leeds weather today"]);
    assert.ok(toolNames.includes("web.search"));
    assert.ok(
      !streamedText.includes("<teyrin_tool_call>"),
      "tool call XML must never appear in streamed UI text",
    );
    assert.ok(streamedText.includes("12°C"));
    assert.ok(citationsCount >= 1);

    // Persisted conversation preserves sourceId (web_<hash>) and page title (never raw URL).
    const saved = await runtime.getConversation(conversationId);
    const savedRun = saved?.runs.at(-1);
    assert.ok(savedRun && savedRun.citations.length >= 1);
    assert.match(savedRun.citations[0]!.sourceId ?? "", /^web_[a-f0-9]{64}$/u);
    assert.equal(savedRun.citations[0]!.title, "Leeds weather - Met Office");
    assert.equal(
      savedRun.citations[0]!.locator,
      "https://weather.metoffice.gov.uk/forecast/gcwfhhc2f",
    );
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("opencode is a first-class local CLI provider with a native ACP engine", () => {
  const definition = createLocalCliProviderDefinition("opencode-cli");
  assert.equal(definition.id, "opencode-cli");
  assert.equal(definition.displayName, "OpenCode (Local CLI)");
  assert.equal(localCliDisplayNameFor("opencode-cli"), "OpenCode (Local CLI)");
  assert.deepEqual(
    localCliModelsFor("opencode-cli").map((model) => model.id),
    ["opencode-cli-default"],
  );
  assert.ok(
    definition.policy.endpointProfile.permittedModels.includes(
      "opencode-cli-default",
    ),
  );
  assert.equal(definition.policy.endpointProfile.dataHandling.local, false);
});

test("OpenCode cost classes trust provider identity, not a free model-name suffix", () => {
  assert.equal(openCodeModelCostClass("ollama/qwen3:8b"), "local");
  // A "-free" suffix does not prove the serving provider, endpoint or price.
  assert.equal(
    openCodeModelCostClass("opencode/deepseek-v4.1-flash-free"),
    "metered_unknown",
  );
  assert.equal(
    openCodeModelCostClass("deepseek/deepseek-v4-pro"),
    "metered_unknown",
  );
  assert.equal(
    openCodeModelCostClass("opencode/big-pickle"),
    "metered_unknown",
  );
  assert.equal(isKnownFreeCliModel("opencode-cli", "ollama/qwen3:8b"), true);
  assert.equal(
    isKnownFreeCliModel("opencode-cli", "opencode/subq-savant-1.4-free"),
    false,
  );
  assert.equal(
    isKnownFreeCliModel("opencode-cli", "deepseek/deepseek-v4-pro"),
    false,
  );
  assert.equal(isKnownFreeCliModel("claude-cli", "sonnet"), true);
});
