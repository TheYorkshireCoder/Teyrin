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
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import {
  createBoundedProviderAdapter,
  createLocalCliAdapter,
  type LocalCliChildProcess,
} from "@teyrin/model-fabric";
import { createDuckDuckGoAdapter } from "@teyrin/research-fabric";

import { safeChatError } from "../src/main/chat-errors.js";
import {
  FounderDesktopRuntime,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { withoutExa } from "./without-exa.js";

const scope = {
  tenantId: "tenant_wavea",
  userId: "user_wavea",
  workspaceId: "workspace_wavea",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-27T08:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_wavea",
  expiresAt: "2099-11-27T08:00:00.000Z",
  processInstanceId: "process_wavea",
  scope,
  sessionId: "session_wavea",
  transport: "electron-ipc",
};

function safeRm(dir: string): void {
  try {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  } catch {
    // Windows SQLite WAL file handles can linger briefly in temp dirs.
  }
}

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function textSseResponse(model: string, text: string): Response {
  const chunks = [
    {
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    },
    {
      choices: [{ delta: {}, finish_reason: "stop" }],
      model,
    },
  ];
  const lines = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 20, prompt_tokens: 80, total_tokens: 100 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

class MockCliProcess extends EventEmitter implements LocalCliChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 99999;
  stdinText = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinText += chunk.toString();
    });
  }

  kill(): boolean {
    return true;
  }
}

test("Wave A Bug #1: 30-line normal markdown passes as internal, while explicit Confidential reports diagnostic preflight & error preserved by safeChatError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-conf-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({
          policy,
        }: {
          policy: ModelExecutionPolicyV2;
        }) =>
          createBoundedProviderAdapter({
            fetchImplementation: async () =>
              textSseResponse("deepseek-v4-flash", "Normal reply."),
            policy,
          }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    await runtime.configureProvider(
      "deepseek",
      "sk-test-deepseek-wavea-123456",
    );
    // The owner turned DeepSeek off for confidential content.
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "deepseek",
    });

    // 1. 30-line normal markdown prompt is NOT brick-walled as confidential.
    const thirtyLinePrompt = Array.from(
      { length: 30 },
      (_, i) => `- Normal item ${i + 1}: explain how TypeScript types work`,
    ).join("\n");
    const normalPreflight = await runtime.preflightChat({
      prompt: thirtyLinePrompt,
      routeId: "auto",
    });
    assert.equal(normalPreflight.classification, "internal");
    assert.equal(normalPreflight.confidentialRouteBlocked, false);
    assert.deepEqual(normalPreflight.warnings, []);

    // 2. Legitimately confidential prompt flags confidentialRouteBlocked + reason + active provider.
    const confPreflight = await runtime.preflightChat({
      prompt: "Please review this confidential settlement proposal.",
      routeId: "auto",
    });
    assert.equal(confPreflight.classification, "confidential");
    assert.equal(confPreflight.confidentialRouteBlocked, true);
    assert.equal(
      confPreflight.classificationReason,
      "contains confidential keywords",
    );
    assert.equal(confPreflight.activeProviderId, "deepseek");
    assert.equal(confPreflight.activeProviderLabel, "DeepSeek");
    assert.ok(
      confPreflight.warnings.some(
        (w) =>
          w.includes("private (contains confidential keywords)") &&
          w.includes("Allow one in Models & Keys"),
      ),
      `expected diagnostic confidential warning, got: ${confPreflight.warnings.join(" | ")}`,
    );

    // 3. Streaming that confidential turn throws clear diagnostic preserved verbatim by safeChatError.
    let caught: unknown;
    try {
      for await (const ev of runtime.streamChat({
        conversationId: "conv_conf_block",
        prompt: "Please review this confidential settlement proposal.",
        routeId: "auto",
      })) {
        assert.ok(ev.type);
      }
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(
      caught.message,
      /This message looks private \(contains confidential keywords\), and no cloud model may see private files yet\. Allow one in Models & Keys, or switch to a local model\./u,
    );
    assert.equal(safeChatError(caught), caught.message);

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A Privacy Bug: excludeMemory=true writes 0 memories (both explicit statements and background proposals)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-mem-"));
  let backgroundCalls = 0;
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({
          policy,
        }: {
          policy: ModelExecutionPolicyV2;
        }) =>
          createBoundedProviderAdapter({
            fetchImplementation: async (_input, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                messages?: { content?: unknown; role?: string }[];
              };
              const sysText = String(body.messages?.[0]?.content ?? "");
              if (sysText.includes("propose") || sysText.includes("memory")) {
                backgroundCalls += 1;
                return textSseResponse(
                  "deepseek-v4-flash",
                  JSON.stringify({
                    candidates: [
                      { category: "preference", text: "Owner prefers tea." },
                    ],
                  }),
                );
              }
              return textSseResponse("deepseek-v4-flash", "Noted privately.");
            },
            policy,
          }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    await runtime.configureProvider("deepseek", "sk-test-deepseek-mem-123456");
    runtime.setAutomaticMemoryPreference("on");

    // 1. Send an explicit memory statement with excludeMemory: true through prepareChatExecution + streamChat.
    const privateInput = {
      conversationId: "conv_private_nomem",
      excludeMemory: true,
      prompt:
        "Remember that my favourite drink is oolong tea. I live in Leeds.",
      routeId: "deepseek" as const,
    };
    const execution = runtime.prepareChatExecution(privateInput);
    for await (const ev of runtime.streamChat(privateInput, undefined, {
      execution,
    })) {
      assert.ok(ev.type);
    }
    // Give any fire-and-forget microtasks a tick to flush.
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(
      runtime.getMemoryState().items.length,
      0,
      "excludeMemory: true MUST write 0 memories",
    );
    assert.equal(
      backgroundCalls,
      0,
      "excludeMemory: true MUST NOT trigger background memory extraction",
    );

    // 2. Positive control: without excludeMemory, explicit statement IS stored.
    const publicInput = {
      conversationId: "conv_normal_mem",
      prompt: "Remember that my favourite drink is green tea.",
      routeId: "deepseek" as const,
    };
    const exec2 = runtime.prepareChatExecution(publicInput);
    for await (const ev of runtime.streamChat(publicInput, undefined, {
      execution: exec2,
    })) {
      assert.ok(ev.type);
    }
    assert.ok(
      runtime.getMemoryState().items.length >= 1,
      "normal chat without excludeMemory should still persist explicit memory",
    );

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A Bug #5: fresh chat whose first turn fails is immediately listed by getConversations()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-failed-chat-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    const input = {
      conversationId: "conv_failed_first_turn",
      prompt: "Hello before route failure",
      routeId: "auto" as const,
    };
    const execution = runtime.prepareChatExecution(input);
    runtime.settleChatExecution(execution, "failed", "chat_start_failed");

    const conversations = runtime.getConversations();
    const found = conversations.find((c) => c.id === "conv_failed_first_turn");
    assert.ok(
      found,
      "failed fresh chat must immediately appear in listConversations()",
    );
    assert.equal(found.messages.length, 1);
    assert.equal(found.messages[0]!.content, "Hello before route failure");
    assert.equal(found.runs.length, 1);
    assert.equal(found.runs[0]!.status, "retryable");

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A Bug #7: image-paste warning uses singular grammar and friendly model label matching Context Inspector routeDisplayName", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-img-warn-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "claude",
            defaultModel: "claude-cli-default",
            displayName: "Claude (Subscription)",
            id: "claude-cli",
            installHint: "npm i -g @anthropic-ai/claude-code",
            installed: true,
            loginHint: "Run claude",
          },
          {
            authStatus: "authenticated",
            command: "agy",
            defaultModel: "antigravity-cli-default",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "Install Antigravity",
            installed: true,
            loginHint: "Run agy",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    // Claude Code now receives images (stream-json), so no warning there.
    const claude = await runtime.preflightChat({
      modelId: "sonnet",
      pastedImagesCount: 1,
      prompt: "Describe this screenshot",
      routeId: "claude-cli",
    });
    assert.equal(
      claude.routeDisplayName,
      "Claude (Subscription) · Claude Sonnet",
    );
    assert.equal(claude.supportsVision, true);
    assert.equal(
      claude.warnings.some((warning) => /image input/.test(warning)),
      false,
    );

    // Antigravity's CLI takes text only, so it still warns.
    const single = await runtime.preflightChat({
      modelId: "antigravity-cli-default",
      pastedImagesCount: 1,
      prompt: "Describe this screenshot",
      routeId: "antigravity-cli",
    });
    assert.equal(single.supportsVision, false);
    assert.ok(
      single.warnings.includes(
        "This chat has an attached image, but Antigravity Default does not support image input.",
      ),
      `expected singular warning with friendly model name, got: ${single.warnings.join(" | ")}`,
    );

    const plural = await runtime.preflightChat({
      modelId: "antigravity-cli-default",
      pastedImagesCount: 2,
      prompt: "Compare these screenshots",
      routeId: "antigravity-cli",
    });
    assert.ok(
      plural.warnings.includes(
        "This chat has attached images, but Antigravity Default does not support image input.",
      ),
      `expected plural warning with friendly model name, got: ${plural.warnings.join(" | ")}`,
    );

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A Bug #2: Codex CLI live web query populates tool progress, [1] citations, and Sources drawer entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-codex-web-"));
  let codexTurn = 0;
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(
              async () =>
                new Response(
                  `<html><body><div class="result"><a class="result__a" href="https://www.bbc.co.uk/weather/leeds">Leeds Weather - BBC Weather</a><a class="result__snippet">Leeds weather today: 14C, light breeze, partly cloudy.</a></div></body></html>`,
                  { headers: { "content-type": "text/html" }, status: 200 },
                ),
            ),
            limits,
          ),
        createLocalCliAdapter: (opts) =>
          createLocalCliAdapter({
            ...opts,
            // Teyrin's own search, for turns where the account may not search.
            allowNativeWebSearch: () => false,
            platform: "win32",
            resolveCommand: async () => "C:\\bin\\codex.exe",
            spawnImplementation: (_command, args) => {
              assert.ok(
                args.includes("web_search=disabled"),
                "codex-cli must disable native web_search",
              );
              const turn = codexTurn++;
              const child = new MockCliProcess();
              child.stdin.on("finish", () => {
                if (turn === 0) {
                  child.stdout.write(
                    JSON.stringify({
                      item: {
                        id: "ws_1",
                        query: "Leeds weather today",
                        type: "web_search",
                      },
                      type: "item.completed",
                    }) + "\n",
                  );
                  child.stdout.write(
                    JSON.stringify({
                      type: "turn.completed",
                      usage: { input_tokens: 50, output_tokens: 15 },
                    }) + "\n",
                  );
                } else {
                  const sourceIdMatch =
                    /"sourceId"\s*:\s*"([A-Za-z0-9._:-]+)"/u.exec(
                      child.stdinText,
                    );
                  const citeToken = sourceIdMatch
                    ? `[[cite:${sourceIdMatch[1]}]]`
                    : "[1]";
                  child.stdout.write(
                    JSON.stringify({
                      item: {
                        id: "msg_final",
                        text: `Leeds is 14C and partly cloudy today ${citeToken}.`,
                        type: "agent_message",
                      },
                      type: "item.completed",
                    }) + "\n",
                  );
                  child.stdout.write(
                    JSON.stringify({
                      type: "turn.completed",
                      usage: { input_tokens: 120, output_tokens: 25 },
                    }) + "\n",
                  );
                }
                child.stdout.end();
                child.emit("close", 0, null);
              });
              return child;
            },
          }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "codex",
            defaultModel: "codex-cli-default",
            displayName: "ChatGPT / Codex (Subscription)",
            id: "codex-cli",
            installHint: "npm i -g @openai/codex",
            installed: true,
            loginHint: "Run codex",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    runtime.setWebResearchPreference("automatic");

    const events: FounderChatStreamEventV1[] = [];
    for await (const ev of runtime.streamChat(
      {
        conversationId: "conv_codex_leeds",
        prompt: "What's the weather outlook in Leeds this week?",
        routeId: "codex-cli",
      },
      undefined,
      {
        allowAutomaticWebSearch: true,
        confirmWebQuery: async () => true,
      },
    )) {
      events.push(ev);
    }

    const toolEvents = events.filter((e) => e.type === "chat.tool_progress");
    assert.ok(
      toolEvents.some(
        (e) => "toolProgress" in e && e.toolProgress?.toolName === "web.search",
      ),
      "Codex live web query must emit web.search tool progress card",
    );
    const citationEvents = events.filter((e) => e.type === "chat.citation");
    assert.ok(
      citationEvents.length >= 1,
      "Codex live web query must populate Sources drawer citations",
    );
    const firstCitation = citationEvents[0];
    assert.ok(firstCitation && "citation" in firstCitation);
    assert.equal(
      firstCitation.citation?.citation.locator,
      "https://www.bbc.co.uk/weather/leeds",
    );
    const answerText = events
      .filter((e) => e.type === "chat.delta")
      .map((e) =>
        "content" in e && typeof e.content === "string" ? e.content : "",
      )
      .join("");
    assert.match(answerText, /\[\[cite:[^\]]+\]\]/u);

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A Task #7B: updateProjectDecision edits title, summary, and rationale inline and rejects unknown IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-decisions-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    const created = runtime.saveProjectDecision({
      decision: "Use SQLite for local state.",
      projectId: "proj_alpha",
      rationale: "Fast embedded storage.",
      title: "Local storage engine",
    });

    const updated = runtime.updateProjectDecision({
      decisionId: created.id,
      rationale: "Fast embedded encrypted storage with WAL.",
      summary: "Use SQLite + safeStorage for local state.",
      title: "Encrypted local storage engine",
    });

    assert.equal(updated.id, created.id);
    assert.equal(updated.projectId, "proj_alpha");
    assert.equal(updated.createdAt, created.createdAt);
    assert.equal(updated.title, "Encrypted local storage engine");
    assert.equal(updated.decision, "Use SQLite + safeStorage for local state.");
    assert.equal(
      updated.rationale,
      "Fast embedded encrypted storage with WAL.",
    );

    const listed = runtime.listProjectDecisions("proj_alpha");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.title, "Encrypted local storage engine");

    assert.throws(
      () =>
        runtime.updateProjectDecision({
          decisionId: "dec_missing_id",
          title: "Nope",
        }),
      /not found/u,
    );

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Wave A P0 Bug: explicit manual AllModels (DeepSeek) selection routes strictly to AllModels and NEVER silently fails over to GPT/Codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-wavea-allmodels-"));
  const httpCalls: { model: string; url: string }[] = [];
  let codexCalls = 0;
  let failAllModels = false;
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({
          policy,
        }: {
          policy: ModelExecutionPolicyV2;
        }) =>
          createBoundedProviderAdapter({
            fetchImplementation: async (input, init) => {
              const url = String(input);
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                model?: string;
              };
              const model = body.model ?? "";
              httpCalls.push({ model, url });
              if (url.includes("api.allmodels.io") && failAllModels) {
                return new Response("upstream unavailable", { status: 503 });
              }
              return textSseResponse(
                model || "deepseek/deepseek-v4.1-flash-abliterated",
                url.includes("api.allmodels.io")
                  ? "Answered by AllModels DeepSeek."
                  : "Answered by GPT.",
              );
            },
            policy,
          }),
        createLocalCliAdapter: (opts) =>
          createLocalCliAdapter({
            ...opts,
            platform: "win32",
            resolveCommand: async () => "C:\\bin\\codex.exe",
            spawnImplementation: () => {
              codexCalls += 1;
              const child = new MockCliProcess();
              child.stdin.on("finish", () => {
                child.stdout.write(
                  JSON.stringify({
                    item: {
                      id: "msg_codex",
                      text: "Answered by Codex GPT.",
                      type: "agent_message",
                    },
                    type: "item.completed",
                  }) + "\n",
                );
                child.stdout.write(
                  JSON.stringify({
                    type: "turn.completed",
                    usage: { input_tokens: 10, output_tokens: 10 },
                  }) + "\n",
                );
                child.stdout.end();
                child.emit("close", 0, null);
              });
              return child;
            },
          }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "codex",
            defaultModel: "codex-cli-default",
            displayName: "ChatGPT / Codex (Subscription)",
            id: "codex-cli",
            installHint: "npm i -g @openai/codex",
            installed: true,
            loginHint: "Run codex",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    await runtime.configureProvider("allmodels", "sk-test-allmodels-key");
    await runtime.configureProvider("openai", "sk-test-openai-key");
    runtime.setAutomaticMemoryPreference("off");
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "allmodels",
    });
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });

    const targetModel = "deepseek/deepseek-v4.1-flash-abliterated";

    // 1. Preflight resolves AllModels + DeepSeek cleanly.
    const preflight = await runtime.preflightChat({
      modelId: targetModel,
      prompt: "Explain tail call optimisation.",
      routeId: "allmodels",
    });
    assert.equal(preflight.activeProviderId, "allmodels");
    assert.equal(preflight.activeProviderLabel, "AllModels");
    assert.equal(
      preflight.routeDisplayName,
      "AllModels · DeepSeek V4.1 Flash (Abliterated)",
    );
    assert.equal(preflight.confidentialRouteBlocked, false);

    // 2. Explicit selection routes strictly to AllModels with the exact DeepSeek model ID.
    const events: FounderChatStreamEventV1[] = [];
    for await (const ev of runtime.streamChat({
      conversationId: "conv_allmodels_ok",
      modelId: targetModel,
      prompt: "Say hello from DeepSeek.",
      routeId: "allmodels",
    })) {
      events.push(ev);
    }
    const routed = events.find((ev) => ev.type === "chat.routed");
    assert.ok(routed && "route" in routed);
    assert.equal(routed.route?.profileId, "allmodels");
    assert.equal(routed.route?.model, targetModel);
    const answerText = events
      .filter((ev) => ev.type === "chat.delta")
      .map((ev) =>
        "content" in ev && typeof ev.content === "string" ? ev.content : "",
      )
      .join("");
    assert.equal(answerText, "Answered by AllModels DeepSeek.");
    assert.equal(httpCalls.length, 1);
    assert.equal(
      httpCalls[0]?.url,
      "https://api.allmodels.io/oai/chat/completions",
    );
    assert.equal(httpCalls[0]?.model, targetModel);
    assert.equal(codexCalls, 0);

    // 3. If AllModels fails (HTTP 503), surface the failure and NEVER silently fail over to OpenAI/Codex GPT.
    failAllModels = true;
    let failureError: unknown;
    try {
      for await (const ev of runtime.streamChat({
        conversationId: "conv_allmodels_fail",
        modelId: targetModel,
        prompt: "Try DeepSeek while AllModels is down.",
        routeId: "allmodels",
      })) {
        assert.ok(ev.type);
      }
    } catch (error) {
      failureError = error;
    }
    assert.ok(
      failureError instanceof Error,
      "explicit AllModels failure must reject instead of failing over to GPT",
    );
    assert.equal(
      safeChatError(failureError),
      "The selected provider is temporarily unavailable. Try again shortly.",
    );
    assert.ok(
      httpCalls.every((call) => call.url.includes("api.allmodels.io")),
      `expected zero calls to OpenAI/GPT, got: ${JSON.stringify(httpCalls)}`,
    );
    assert.equal(codexCalls, 0, "expected zero calls to Codex CLI");

    // 4. Even when OpenAI is opted into Confidential Cloud, explicit AllModels on a Confidential prompt
    //    must NEVER silently switch to OpenAI GPT.
    failAllModels = false;
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const confPreflight = await runtime.preflightChat({
      modelId: targetModel,
      prompt: "Please review this confidential merger memo.",
      routeId: "allmodels",
    });
    assert.equal(confPreflight.confidentialRouteBlocked, true);
    assert.equal(confPreflight.activeProviderId, "allmodels");
    assert.equal(confPreflight.routeDisplayName, undefined);

    let confError: unknown;
    try {
      for await (const ev of runtime.streamChat({
        conversationId: "conv_allmodels_conf",
        modelId: targetModel,
        prompt: "Please review this confidential merger memo.",
        routeId: "allmodels",
      })) {
        assert.ok(ev.type);
      }
    } catch (error) {
      confError = error;
    }
    assert.ok(confError instanceof Error);
    assert.match(
      confError.message,
      /This message looks private \(contains confidential keywords\), and AllModels may not see private files yet\./u,
    );
    assert.equal(safeChatError(confError), confError.message);
    assert.ok(
      httpCalls.every((call) => call.url.includes("api.allmodels.io")),
      "confidential explicit AllModels turn must never leak or switch to OpenAI GPT",
    );
    assert.equal(codexCalls, 0);

    runtime.close();
  } finally {
    safeRm(dir);
  }
});

test("Mid-loop Confidential escalation on code review names the blocked CLI provider cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-midloop-conf-"));
  let cliRound = 0;
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createLocalCliAdapter: (opts) =>
          createLocalCliAdapter({
            ...opts,
            platform: "win32",
            resolveCommand: async () => "C:\\bin\\antigravity.exe",
            spawnImplementation: () => {
              cliRound += 1;
              const child = new MockCliProcess();
              child.stdin.on("finish", () => {
                child.stdout.write(
                  JSON.stringify({
                    session_id: "agy-sess-1",
                    text: "<teyrin_tool_call_" + ">",
                  }),
                );
                child.stdout.end();
                child.emit("close", 0, null);
              });
              return child as never;
            },
          }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "antigravity",
            defaultModel: "gemini-4-carbon-high",
            displayName: "Antigravity (Google)",
            id: "antigravity-cli",
            installHint: "Install Antigravity",
            installed: true,
            loginHint: "Sign in",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    await runtime.openCodeFolder(dir);
    await runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "antigravity-cli",
    });

    // Explicitly check preflight warning before wasting tool calls when coding workspace is attached
    const preflight = await runtime.preflightChat({
      modelId: "gemini-4-carbon-high",
      prompt: "Review this repo",
      routeId: "antigravity-cli",
    });
    assert.ok(
      preflight.warnings.some((w) =>
        w.includes("Allow Google Antigravity (Subscription)"),
      ),
      `expected proactive confidential coding warning, got: ${preflight.warnings.join(" | ")}`,
    );

    // Check confidentialBlockedMessage on an explicit CLI turn even with 0 confidential providers enabled
    let caught: unknown;
    try {
      for await (const ev of runtime.streamChat({
        conversationId: "conv_midloop_conf",
        modelId: "gemini-4-carbon-high",
        prompt: "Review this confidential settlement proposal.",
        routeId: "antigravity-cli",
      })) {
        assert.ok(ev.type);
      }
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.match(
      caught.message,
      /Google Antigravity \(Subscription\) may not see private files yet\. Allow Google Antigravity \(Subscription\) in Models & Keys/u,
    );
    assert.equal(cliRound, 0);

    runtime.close();
  } finally {
    safeRm(dir);
  }
});
