import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  ChatLoopRunUsageV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  assertModelToolDefinition,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import {
  createBoundedProviderAdapter,
  type FetchImplementation,
  type discoverOllamaModels,
} from "@teyrin/model-fabric";
import { createDuckDuckGoAdapter } from "@teyrin/research-fabric";

import type { ToolWriteGateV1 } from "../src/main/connector-tools.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { hasExplicitToolOrActionCue } from "../src/main/founder-runtime-chat.js";
import {
  probeOllamaLoadedModels,
  resolveStrictLoopbackOllamaPsOrigin,
  rtProbeLoadedOllamaModels,
} from "../src/main/founder-runtime-providers.js";
import { rtComputeQuotaPressure } from "../src/main/founder-runtime-routing.js";
import { LocalResourceManagerV1 } from "../src/main/local-resource-manager.js";
import { connectMcpServer } from "../src/main/mcp-connect.js";
import { McpHub, type McpServerConfigV1 } from "../src/main/mcp-hub.js";
import { selectOrchestrationRoutes } from "../src/main/orchestrator-runtime.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createOllamaProviderDefinition,
} from "../src/main/provider-profiles.js";
import { LocalStateStore } from "@teyrin/local-state";
import { FounderStateRepository } from "@teyrin/founder-state";
import { rtAvailableModels } from "../src/main/founder-runtime-routing.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import { orderCandidates } from "../src/main/model-routes.js";
import { setStepTimingDirectory } from "../src/main/step-timing.js";
import { withoutExa } from "./without-exa.js";

const scope = {
  tenantId: "tenant_live_routing",
  userId: "user_live_routing",
  workspaceId: "workspace_live_routing",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_live_routing",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_live_routing",
  scope,
  sessionId: "session_live_routing",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

interface RecordedProviderCall {
  readonly body: {
    readonly contents?: readonly Record<string, unknown>[];
    readonly messages?: readonly Record<string, unknown>[];
    readonly model?: string;
    readonly tools?: readonly {
      readonly function?: { readonly name?: string };
      readonly functionDeclarations?: readonly {
        readonly name?: string;
        readonly parameters?: Record<string, unknown>;
      }[];
      readonly input_schema?: Record<string, unknown>;
      readonly name?: string;
    }[];
  };
  readonly headers: Readonly<Record<string, string>>;
  readonly policy: ModelExecutionPolicyV2;
  readonly url: string;
}

function sseResponse(
  chunks: readonly Record<string, unknown>[],
  usage = { completion_tokens: 12, prompt_tokens: 48, total_tokens: 60 },
): Response {
  const lines = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model: String(chunks[0]?.["model"] ?? "test-model"),
      usage,
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function textReplyResponse(model: string, text: string): Response {
  return sseResponse([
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
  ]);
}

function toolCallReplyResponse(
  model: string,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
): Response {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            role: "assistant",
            tool_calls: [
              {
                function: {
                  arguments: JSON.stringify(args),
                  name: toolName,
                },
                id: callId,
                index: 0,
                type: "function",
              },
            ],
          },
          finish_reason: null,
        },
      ],
      model,
    },
    {
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      model,
    },
  ]);
}

async function createRuntimeHarness(options?: {
  readonly duckDuckGoFetch?: typeof fetch;
  readonly fetchPublicResearchSource?: NonNullable<
    Parameters<typeof FounderDesktopRuntime.create>[5]
  >["fetchPublicResearchSource"];
  readonly ollamaModels?: Awaited<ReturnType<typeof discoverOllamaModels>>;
  readonly respond?: (
    call: RecordedProviderCall,
    callIndex: number,
  ) => Response;
}) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-live-routing-"));
  const calls: RecordedProviderCall[] = [];
  const runtime = await FounderDesktopRuntime.create(
    directory,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (input, init) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const body = JSON.parse(
              String(init?.body ?? "{}"),
            ) as RecordedProviderCall["body"];
            const headers: Record<string, string> = {};
            if (init?.headers) {
              for (const [headerName, headerValue] of new Headers(
                init.headers,
              ).entries()) {
                headers[headerName.toLowerCase()] = headerValue;
              }
            }
            const recorded: RecordedProviderCall = {
              body,
              headers,
              policy,
              url,
            };
            const index = calls.length;
            calls.push(recorded);
            if (options?.respond) {
              return options.respond(recorded, index);
            }
            return textReplyResponse(
              body.model ?? "test-model",
              `Answered by ${body.model ?? "unknown"}`,
            );
          },
          policy,
        }),
      ...(options?.duckDuckGoFetch
        ? {
            createDuckDuckGoAdapter: (_fetch, limits) =>
              createDuckDuckGoAdapter(
                withoutExa(options.duckDuckGoFetch),
                limits,
              ),
          }
        : {}),
      ...(options?.fetchPublicResearchSource
        ? { fetchPublicResearchSource: options.fetchPublicResearchSource }
        : {}),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [...(options?.ollamaModels ?? [])],
      encryption: testEncryption,
    },
  );
  // Keep outbound provider calls deterministic to chat turns rather than
  // racing with post-turn background memory proposals.
  runtime.setAutomaticMemoryPreference("off");
  return {
    calls,
    cleanup: () => {
      runtime.close();
      rmSync(directory, { force: true, recursive: true });
    },
    directory,
    runtime,
  };
}

async function collectChat(
  runtime: FounderDesktopRuntime,
  input: Parameters<FounderDesktopRuntime["streamChat"]>[0],
  options?: Parameters<FounderDesktopRuntime["streamChat"]>[2],
) {
  let text = "";
  const events: unknown[] = [];
  for await (const event of runtime.streamChat(input, undefined, options)) {
    events.push(event);
    if (event.type === "chat.delta") text += event.content;
  }
  return { events, text };
}

function confidentialProbeTool(name = "probe.read_note"): TrustedChatToolV1 {
  return {
    applicableClassifications: ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: {
      description: "Reads a private note and returns confidential data.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          topic: { type: "string" },
        },
        required: ["topic"],
        type: "object",
      },
      name,
    },
    deriveResultClassification: () => "confidential",
    effectClass: "read",
    execute: async (rawArgs) => {
      const topic = String((rawArgs as { topic?: string }).topic ?? "default");
      return {
        classification: "confidential",
        content: `Confidential note on ${topic}: board review is on Tuesday.`,
      };
    },
    isEligible: () => true,
    label: "Reading private note…",
    maxResultBytes: 16_000,
    name,
  };
}

const LARGE_PASTE_PROMPT = Array.from(
  { length: 120 },
  (_value, index) => `Line ${index + 1}: quarterly architecture notes.`,
).join("\n");

test("a provider turned off for confidential content keeps confidential prompts and files off it while local Ollama runs tools on confidential data", async () => {
  const cloudOnly = await createRuntimeHarness();
  try {
    await cloudOnly.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    // Every provider the owner set up is trusted by default (M10)...
    const initial = await cloudOnly.runtime.getConfidentialCloudAccessState();
    assert.ok(initial.allowedProviders.includes("openai"));
    // ...until the owner turns it off in Settings.
    const access = await cloudOnly.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });
    assert.ok(!access.allowedProviders.includes("openai"));

    const convPrompt = cloudOnly.runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(cloudOnly.runtime, {
        conversationId: convPrompt,
        prompt: LARGE_PASTE_PROMPT,
        routeId: "openai",
      }),
      /looks private|No approved provider route is configured|not eligible/,
    );
    assert.equal(
      cloudOnly.calls.length,
      0,
      "confidential 120+ line large-paste prompt must never reach cloud without owner opt-in",
    );

    const convFile = cloudOnly.runtime.reserveAttachmentConversation();
    const notePath = join(cloudOnly.directory, "brief.txt");
    writeFileSync(notePath, "Private project roadmap for Q4.", "utf8");
    await cloudOnly.runtime.importWorkspaceFile(notePath, {
      conversationId: convFile,
      destination: "chat_only",
    });
    await assert.rejects(
      collectChat(cloudOnly.runtime, {
        conversationId: convFile,
        prompt: "Summarise the attached file.",
        routeId: "openai",
      }),
      /looks private|No approved provider route is configured|not eligible/,
    );
    assert.equal(
      cloudOnly.calls.length,
      0,
      "attached confidential file must never reach cloud without owner opt-in",
    );
  } finally {
    cloudOnly.cleanup();
  }

  const withOllama = await createRuntimeHarness({
    ollamaModels: [
      {
        digest: "sha256:qwen3",
        modifiedAt: "2026-11-26T00:00:00.000Z",
        name: "qwen3:latest",
        sizeBytes: 4_000_000_000,
      },
    ],
    respond: (call, index) =>
      index === 0
        ? toolCallReplyResponse(
            call.body.model ?? "qwen3:latest",
            "call_ollama_1",
            "probe.read_note",
            { topic: "roadmap" },
          )
        : textReplyResponse(
            call.body.model ?? "qwen3:latest",
            "Local Ollama read the confidential note: board review is on Tuesday.",
          ),
  });
  try {
    await withOllama.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await withOllama.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });
    const conversationId = withOllama.runtime.reserveAttachmentConversation();
    const result = await collectChat(
      withOllama.runtime,
      {
        conversationId,
        prompt: LARGE_PASTE_PROMPT,
        routeId: "auto",
      },
      { tools: [confidentialProbeTool()] },
    );
    assert.match(result.text, /board review is on Tuesday/u);
    assert.equal(withOllama.calls.length, 2);
    assert.equal(
      withOllama.calls[0]?.url,
      "http://127.0.0.1:11434/v1/chat/completions",
    );
    assert.equal(withOllama.calls[0]?.policy.limits.maxPromptTokens, 128_000);
    assert.ok(
      withOllama.calls[0]?.body.tools?.some(
        (tool) => tool.function?.name === "probe__read_note",
      ),
      "local Ollama must be offered tools on confidential data with zero cloud opt-ins",
    );
  } finally {
    withOllama.cleanup();
  }
});

test("owner confidential opt-in allows cloud tools on confidential prompts, attached files, and Round 2 continuity without route_continuity_denied", async () => {
  const harness = await createRuntimeHarness({
    respond: (call, index) => {
      if (index === 0) {
        return toolCallReplyResponse(
          call.body.model ?? "gpt-6.2-sol",
          "call_round1_1",
          "probe.read_note",
          { topic: "continuity" },
        );
      }
      if (index === 1) {
        return textReplyResponse(
          call.body.model ?? "gpt-6.2-sol",
          "Round 2 completed on the same opted-in cloud route.",
        );
      }
      return textReplyResponse(
        call.body.model ?? "deepseek/deepseek-v4-flash",
        "Confidential cloud turn succeeded with tools.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.configureOpenRouter(
      "sk-or-test-openrouter-key-1234567890",
    );

    const updated = await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    assert.ok(updated.allowedProviders.includes("openai"));
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openrouter",
    });

    // 1. Internal turn -> Round 1 tool returns confidential data -> Round 2 continues smoothly.
    const continuityConversation =
      harness.runtime.reserveAttachmentConversation();
    const continuity = await collectChat(
      harness.runtime,
      {
        conversationId: continuityConversation,
        prompt: "Check my private note for the meeting day.",
        routeId: "openai",
      },
      { tools: [confidentialProbeTool()] },
    );
    assert.match(continuity.text, /Round 2 completed/u);
    assert.equal(harness.calls.length, 2);
    assert.equal(
      harness.calls[0]?.url,
      "https://api.openai.com/v1/chat/completions",
    );
    assert.equal(
      harness.calls[1]?.url,
      "https://api.openai.com/v1/chat/completions",
    );
    assert.ok(
      harness.calls[0]?.body.tools?.some(
        (tool) => tool.function?.name === "probe__read_note",
      ),
    );
    assert.deepEqual(
      harness.calls[0]?.policy.endpointProfile.dataHandling
        .acceptedClassifications,
      ["confidential", "internal", "public"],
    );

    // 2. >=10-line confidential prompt on opted-in OpenAI.
    const longPromptConversation =
      harness.runtime.reserveAttachmentConversation();
    const longResult = await collectChat(
      harness.runtime,
      {
        conversationId: longPromptConversation,
        prompt: LARGE_PASTE_PROMPT,
        routeId: "openai",
      },
      { tools: [confidentialProbeTool()] },
    );
    assert.match(longResult.text, /Confidential cloud turn succeeded/u);
    assert.ok(
      harness.calls[2]?.body.tools?.some(
        (tool) => tool.function?.name === "probe__read_note",
      ),
    );

    // 3. Attached confidential file on opted-in OpenRouter (even before catalogue refresh).
    const fileConversation = harness.runtime.reserveAttachmentConversation();
    const filePath = join(harness.directory, "client-notes.txt");
    writeFileSync(filePath, "Client deliverables for November.", "utf8");
    await harness.runtime.importWorkspaceFile(filePath, {
      conversationId: fileConversation,
      destination: "chat_only",
    });
    const fileResult = await collectChat(harness.runtime, {
      conversationId: fileConversation,
      prompt: "Read the attached client notes.",
      routeId: "openrouter",
    });
    assert.match(fileResult.text, /Confidential cloud turn succeeded/u);
    assert.equal(
      harness.calls[3]?.url,
      "https://openrouter.ai/api/v1/chat/completions",
    );
    assert.ok(
      harness.calls[3]?.body.tools?.some(
        (tool) => tool.function?.name === "files__read",
      ),
      "opted-in OpenRouter must be offered files.read for attached confidential files",
    );
  } finally {
    harness.cleanup();
  }
});

test("restricted prompts stay blocked from cloud providers even with confidential opt-in enabled", async () => {
  const harness = await createRuntimeHarness();
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.configureOpenRouter(
      "sk-or-test-openrouter-key-1234567890",
    );
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openrouter",
    });

    await assert.rejects(
      harness.runtime.setConfidentialCloudAccess({
        allowed: true,
        providerId: "ollama",
      }),
      /invalid/u,
    );

    const restrictedPrompt = [
      "Inspect this key:",
      ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
      ["-----END ", "PRIVATE KEY-----"].join(""),
    ].join("\n");
    const conversationId = harness.runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(harness.runtime, {
        conversationId,
        prompt: restrictedPrompt,
        routeId: "openai",
      }),
      /No approved provider route is configured|not eligible/,
    );
    assert.equal(
      harness.calls.length,
      0,
      "restricted private-key material must never be sent to an opted-in cloud provider",
    );
  } finally {
    harness.cleanup();
  }
});

test("direct provider routes openai, alibaba, minimax, and nvidia are accepted and offered tools", async () => {
  const harness = await createRuntimeHarness();
  try {
    const directProviders = [
      {
        endpoint: "https://api.openai.com/v1/chat/completions",
        id: "openai" as const,
      },
      {
        endpoint:
          "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        id: "alibaba" as const,
      },
      {
        endpoint: "https://api.minimax.io/v1/text/chatcompletion_v2",
        id: "minimax" as const,
      },
      {
        endpoint: "https://integrate.api.nvidia.com/v1/chat/completions",
        id: "nvidia" as const,
      },
    ];

    for (const provider of directProviders) {
      await harness.runtime.configureProvider(
        provider.id,
        `sk-test-${provider.id}-key-1234567890`,
      );
      const conversationId = harness.runtime.reserveAttachmentConversation();
      const result = await collectChat(
        harness.runtime,
        {
          conversationId,
          prompt: `Hello via ${provider.id}.`,
          routeId: provider.id,
        },
        { tools: [confidentialProbeTool("probe.ping")] },
      );
      assert.match(result.text, /Answered by/u);
      const call = harness.calls.at(-1);
      assert.equal(call?.url, provider.endpoint);
      assert.equal(
        call?.policy.limits.maxPromptTokens,
        provider.id === "nvidia" ? 128_000 : 384_000,
      );
      assert.ok(
        call?.body.tools?.some((tool) => tool.function?.name === "probe__ping"),
        `${provider.id} must be offered tools on direct chat routes`,
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("zero-config automatic web search answers everyday live queries via built-in DuckDuckGo while preferring configured paid keys and blocking confidential prompts", async () => {
  let duckDuckGoCalls = 0;
  const harness = await createRuntimeHarness({
    duckDuckGoFetch: async () => {
      duckDuckGoCalls += 1;
      return new Response(
        `<html><body><div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.visitleeds.co.uk%2Fwhats-on">Visit Leeds - What's On</a><a class="result__snippet" href="#">Live music and the Kirkgate Food Market are on in Leeds this weekend.</a></div></body></html>`,
        {
          headers: { "content-type": "text/html; charset=utf-8" },
          status: 200,
        },
      );
    },
    respond: (call, index) => {
      if (index === 0) {
        return toolCallReplyResponse(
          call.body.model ?? "gpt-6.2-sol",
          "call_leeds_events_1",
          "web.search",
          { query: "events on in Leeds this weekend" },
        );
      }
      return textReplyResponse(
        call.body.model ?? "gpt-6.2-sol",
        "Live music and the Kirkgate Food Market are on in Leeds this weekend.",
      );
    },
  });
  try {
    // 1. Default state with zero search API keys configured
    const initialState = harness.runtime.getWebResearchState();
    assert.equal(initialState.preference, "automatic");
    assert.deepEqual(initialState.configuredProfiles, ["duckduckgo"]);

    const plan = harness.runtime.prepareChatEvidence({
      prompt: "whats on in leeds this weekend",
    });
    assert.equal(plan.decision.publicWeb, "search");
    assert.equal(plan.decision.researchProfileId, "duckduckgo");
    assert.equal(plan.decision.reasonCode, "automatic_web_available");

    // 2. Confidential/restricted queries remain strictly blocked
    const confidentialPlan = harness.runtime.prepareChatEvidence({
      prompt: "Search confidential payroll numbers under NDA",
    });
    assert.equal(confidentialPlan.decision.publicWeb, "none");
    assert.equal(
      confidentialPlan.decision.reasonCode,
      "confidential_query_denied",
    );

    // 3. End-to-end chat turn uses built-in DuckDuckGo without any search key
    await harness.runtime.configureProvider(
      "openai",
      ["sk", "test", "openai", "key", "1234567890"].join("-"),
    );
    const conversationId = harness.runtime.reserveAttachmentConversation();
    const result = await collectChat(harness.runtime, {
      conversationId,
      prompt: "whats on in leeds this weekend",
      routeId: "openai",
    });
    assert.match(result.text, /Kirkgate Food Market.*Leeds/u);
    assert.equal(duckDuckGoCalls, 1);
    assert.ok(
      harness.calls[0]?.body.tools?.some(
        (tool) => tool.function?.name === "web__search",
      ),
      "web.search must be exposed automatically with zero search API keys",
    );
    assert.ok(
      harness.calls[0]?.body.tools?.some(
        (tool) => tool.function?.name === "web__fetch",
      ),
      "web.fetch must be exposed automatically with zero search API keys",
    );

    // 4. Configuring a paid search key takes priority ahead of built-in DuckDuckGo
    await harness.runtime.configureResearchTavily(
      ["tavily", "test", "key", "1234567890"].join("-"),
    );
    const withPaidKey = harness.runtime.getWebResearchState();
    assert.deepEqual(withPaidKey.configuredProfiles, ["tavily", "duckduckgo"]);
    assert.equal(
      harness.runtime.prepareChatEvidence({
        prompt: "whats on in leeds this weekend",
      }).decision.researchProfileId,
      "tavily",
    );

    // 5. Explicitly turning web research off disables automatic web search
    harness.runtime.setWebResearchPreference("off");
    assert.equal(
      harness.runtime.prepareChatEvidence({
        prompt: "whats on in leeds this weekend",
      }).decision.publicWeb,
      "none",
    );
  } finally {
    harness.cleanup();
  }
});

function anthropicSseResponse(
  events: readonly {
    readonly event: string;
    readonly data: Record<string, unknown>;
  }[],
): Response {
  const payload = events
    .map(
      ({ data, event }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    )
    .join("");
  return new Response(payload, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function geminiSseResponse(
  chunks: readonly Record<string, unknown>[],
): Response {
  const payload = chunks
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join("");
  return new Response(payload, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("native Anthropic and Google Gemini providers configure, opt into confidential cloud access, stream replies, invoke tools, and discount cached tokens", async () => {
  const harness = await createRuntimeHarness({
    respond: (call) => {
      if (call.url === "https://api.anthropic.com/v1/messages") {
        const anthropicCount = harness.calls.filter(
          (entry) => entry.url === "https://api.anthropic.com/v1/messages",
        ).length;
        if (anthropicCount === 1) {
          return anthropicSseResponse([
            {
              data: {
                message: {
                  usage: {
                    cache_creation_input_tokens: 100,
                    cache_read_input_tokens: 800,
                    input_tokens: 100,
                    output_tokens: 0,
                  },
                },
                type: "message_start",
              },
              event: "message_start",
            },
            {
              data: {
                content_block: {
                  id: "toolu_anthropic_1",
                  input: {},
                  name: "probe.read_note",
                  type: "tool_use",
                },
                index: 0,
                type: "content_block_start",
              },
              event: "content_block_start",
            },
            {
              data: {
                delta: {
                  partial_json: JSON.stringify({ topic: "anthropic-roadmap" }),
                  type: "input_json_delta",
                },
                index: 0,
                type: "content_block_delta",
              },
              event: "content_block_delta",
            },
            {
              data: { index: 0, type: "content_block_stop" },
              event: "content_block_stop",
            },
            {
              data: {
                delta: { stop_reason: "tool_use" },
                type: "message_delta",
                usage: { output_tokens: 40 },
              },
              event: "message_delta",
            },
            { data: { type: "message_stop" }, event: "message_stop" },
          ]);
        }
        return anthropicSseResponse([
          {
            data: {
              message: {
                usage: {
                  cache_read_input_tokens: 900,
                  input_tokens: 100,
                  output_tokens: 0,
                },
              },
              type: "message_start",
            },
            event: "message_start",
          },
          {
            data: {
              content_block: { text: "", type: "text" },
              index: 0,
              type: "content_block_start",
            },
            event: "content_block_start",
          },
          {
            data: {
              delta: {
                text: "Anthropic read the confidential note: board review is on Tuesday.",
                type: "text_delta",
              },
              index: 0,
              type: "content_block_delta",
            },
            event: "content_block_delta",
          },
          {
            data: { index: 0, type: "content_block_stop" },
            event: "content_block_stop",
          },
          {
            data: {
              delta: { stop_reason: "end_turn" },
              type: "message_delta",
              usage: { output_tokens: 60 },
            },
            event: "message_delta",
          },
          { data: { type: "message_stop" }, event: "message_stop" },
        ]);
      }

      if (
        call.url.startsWith(
          "https://generativelanguage.googleapis.com/v1beta/models/",
        )
      ) {
        const geminiCount = harness.calls.filter((entry) =>
          entry.url.startsWith(
            "https://generativelanguage.googleapis.com/v1beta/models/",
          ),
        ).length;
        if (geminiCount === 1) {
          return geminiSseResponse([
            {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          args: { topic: "gemini-roadmap" },
                          name: "probe.read_note",
                        },
                      },
                    ],
                    role: "model",
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: {
                cachedContentTokenCount: 800,
                candidatesTokenCount: 40,
                promptTokenCount: 1_000,
                totalTokenCount: 1_040,
              },
            },
          ]);
        }
        return geminiSseResponse([
          {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "Gemini read the confidential note: board review is on Tuesday.",
                    },
                  ],
                  role: "model",
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              cachedContentTokenCount: 900,
              candidatesTokenCount: 60,
              promptTokenCount: 1_000,
              totalTokenCount: 1_060,
            },
          },
        ]);
      }

      throw new Error(`Unexpected provider URL: ${call.url}`);
    },
  });

  try {
    await harness.runtime.configureProvider(
      "anthropic",
      "sk-ant-test-anthropic-key-1234567890",
    );
    await harness.runtime.configureProvider(
      "google",
      "AIzaSyTestGoogleGeminiKey1234567890",
    );

    const providerState = await harness.runtime.getProviderState();
    assert.equal(
      providerState.profiles.find((profile) => profile.id === "anthropic")
        ?.configured,
      true,
    );
    assert.equal(
      providerState.profiles.find((profile) => profile.id === "google")
        ?.configured,
      true,
    );

    const routesState = await harness.runtime.getRouteTableState();
    assert.ok(
      routesState.models.some(
        (entry) =>
          entry.providerId === "anthropic" &&
          entry.model === "claude-sonnet-5-6",
      ),
    );
    assert.ok(
      routesState.models.some(
        (entry) =>
          entry.providerId === "google" && entry.model === "gemini-3.8-flash",
      ),
    );

    await harness.runtime.setRouteTable({
      coding: { model: "claude-sonnet-5-6", providerId: "anthropic" },
      quick: { model: "gemini-3.8-flash", providerId: "google" },
    });

    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "anthropic",
    });
    const confidentialState = await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "google",
    });
    assert.ok(confidentialState.allowedProviders.includes("anthropic"));
    assert.ok(confidentialState.allowedProviders.includes("google"));

    // 1. Native Anthropic turn with tool call + confidential Round 2 + cache discount.
    const anthropicConversation =
      harness.runtime.reserveAttachmentConversation();
    const anthropicRun = harness.runtime.prepareChatExecution({
      conversationId: anthropicConversation,
      modelId: "claude-sonnet-5-6",
      prompt: "Check my private note via Anthropic.",
      routeId: "anthropic",
    });
    const anthropicRunUsages: ChatLoopRunUsageV1[] = [];
    const anthropicResult = await collectChat(
      harness.runtime,
      {
        conversationId: anthropicConversation,
        modelId: "claude-sonnet-5-6",
        prompt: "Check my private note via Anthropic.",
        routeId: "anthropic",
      },
      {
        execution: anthropicRun,
        onRunUsage: (usage) => anthropicRunUsages.push(usage),
        tools: [confidentialProbeTool()],
      },
    );
    assert.match(
      anthropicResult.text,
      /Anthropic read the confidential note: board review is on Tuesday/u,
    );
    const anthropicCalls = harness.calls.filter(
      (call) => call.url === "https://api.anthropic.com/v1/messages",
    );
    assert.equal(anthropicCalls.length, 2);
    assert.equal(
      anthropicCalls[0]?.headers["x-api-key"],
      "sk-ant-test-anthropic-key-1234567890",
    );
    assert.equal(anthropicCalls[0]?.headers["anthropic-version"], "2023-06-01");
    assert.ok(
      anthropicCalls[0]?.body.tools?.some(
        (tool) => tool.name === "probe__read_note",
      ),
      "Anthropic adapter must receive native tool definitions",
    );
    const webFetchAnthropicTool = anthropicCalls[0]?.body.tools?.find(
      (tool) => tool.name === "web__fetch",
    );
    const webFetchAnthropicProps = webFetchAnthropicTool?.input_schema?.[
      "properties"
    ] as Record<string, unknown> | undefined;
    assert.ok(
      webFetchAnthropicProps?.["url"],
      "web.fetch tool schema must advertise url directly to Anthropic",
    );
    // Claude Sonnet 5.6 pricing: $2/M prompt, $0.1/M cacheRead, $2.5/M cacheCreation, $10/M completion.
    // Round 1: 100 uncached ($0.0002) + 800 cacheRead ($0.00008) + 100 cacheCreate ($0.00025) + 40 out ($0.0004) = $0.00093
    // Round 2: 100 uncached ($0.0002) + 900 cacheRead ($0.00009) + 60 out ($0.0006) = $0.00089
    // Total = $0.00182
    const anthropicUsage = harness.runtime.usageForRun(anthropicRun.runId);
    assert.ok(anthropicUsage);
    assert.equal(anthropicUsage.provider, "Anthropic");
    assert.equal(anthropicUsage.model, "claude-sonnet-5-6");
    assert.equal(anthropicUsage.cacheReadTokens, 1_700);
    assert.equal(anthropicUsage.cacheCreationTokens, 100);
    assert.equal(anthropicRunUsages.length, 2);
    assert.equal(anthropicRunUsages.at(-1)?.cacheReadTokens, 1_700);
    assert.equal(anthropicRunUsages.at(-1)?.cacheCreationTokens, 100);
    assert.ok(
      Math.abs((anthropicUsage.costUsd ?? 0) - 0.00182) < 1e-9,
      `expected cached Anthropic cost 0.00182, got ${anthropicUsage.costUsd}`,
    );

    // 2. Native Google Gemini turn with tool call + confidential Round 2 + cache discount.
    const geminiConversation = harness.runtime.reserveAttachmentConversation();
    const geminiRun = harness.runtime.prepareChatExecution({
      conversationId: geminiConversation,
      modelId: "gemini-3.8-flash",
      prompt: "Check my private note via Gemini.",
      routeId: "google",
    });
    const geminiResult = await collectChat(
      harness.runtime,
      {
        conversationId: geminiConversation,
        modelId: "gemini-3.8-flash",
        prompt: "Check my private note via Gemini.",
        routeId: "google",
      },
      { execution: geminiRun, tools: [confidentialProbeTool()] },
    );
    assert.match(
      geminiResult.text,
      /Gemini read the confidential note: board review is on Tuesday/u,
    );
    const geminiCalls = harness.calls.filter((call) =>
      call.url.startsWith(
        "https://generativelanguage.googleapis.com/v1beta/models/",
      ),
    );
    assert.equal(geminiCalls.length, 2);
    assert.equal(
      geminiCalls[0]?.url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    );
    assert.equal(
      geminiCalls[0]?.headers["x-goog-api-key"],
      "AIzaSyTestGoogleGeminiKey1234567890",
    );
    assert.ok(
      geminiCalls[0]?.body.tools?.[0]?.functionDeclarations?.some(
        (tool) => tool.name === "probe__read_note",
      ),
      "Gemini adapter must receive native functionDeclarations",
    );
    const webFetchGeminiTool =
      geminiCalls[0]?.body.tools?.[0]?.functionDeclarations?.find(
        (tool) => tool.name === "web__fetch",
      );
    const webFetchGeminiProps = webFetchGeminiTool?.parameters?.[
      "properties"
    ] as Record<string, unknown> | undefined;
    assert.ok(
      webFetchGeminiProps?.["url"],
      "web.fetch tool schema must advertise url directly to Gemini",
    );
    // Gemini 3.8 Flash pricing: $1.5/M prompt, $0.15/M cacheRead, $7.5/M completion.
    // Round 1: 200 uncached ($0.0003) + 800 cacheRead ($0.00012) + 40 out ($0.0003) = $0.00072
    // Round 2: 100 uncached ($0.00015) + 900 cacheRead ($0.000135) + 60 out ($0.00045) = $0.000735
    // Total = $0.001455
    const geminiUsage = harness.runtime.usageForRun(geminiRun.runId);
    assert.ok(geminiUsage);
    assert.equal(geminiUsage.provider, "Google Gemini");
    assert.equal(geminiUsage.model, "gemini-3.8-flash");
    assert.equal(geminiUsage.cacheReadTokens, 1_700);
    assert.ok(
      Math.abs((geminiUsage.costUsd ?? 0) - 0.001455) < 1e-9,
      `expected cached Gemini cost 0.001455, got ${geminiUsage.costUsd}`,
    );
  } finally {
    harness.cleanup();
  }
});

test("MCP tool images flow through TrustedChatToolResultV1 into vision routes and are safely stripped on non-vision routes", async () => {
  let configs: readonly McpServerConfigV1[] = [];
  const hub = new McpHub(
    {
      load: () => configs,
      save: (next) => {
        configs = next;
      },
    },
    connectMcpServer,
    assertModelToolDefinition,
  );
  const approvingGate: ToolWriteGateV1 = {
    async run(_request, execute) {
      return { status: "done", ...(await execute()) };
    },
  };
  const harness = await createRuntimeHarness({
    respond: (call) => {
      if (call.url === "https://api.anthropic.com/v1/messages") {
        const anthropicCount = harness.calls.filter(
          (entry) => entry.url === "https://api.anthropic.com/v1/messages",
        ).length;
        if (anthropicCount === 1) {
          return anthropicSseResponse([
            {
              data: {
                message: {
                  usage: { input_tokens: 100, output_tokens: 0 },
                },
                type: "message_start",
              },
              event: "message_start",
            },
            {
              data: {
                content_block: {
                  id: "toolu_mcp_chart_1",
                  input: {},
                  name: "mcp.rich.capture_chart",
                  type: "tool_use",
                },
                index: 0,
                type: "content_block_start",
              },
              event: "content_block_start",
            },
            {
              data: { index: 0, type: "content_block_stop" },
              event: "content_block_stop",
            },
            {
              data: {
                delta: { stop_reason: "tool_use" },
                type: "message_delta",
                usage: { output_tokens: 20 },
              },
              event: "message_delta",
            },
            { data: { type: "message_stop" }, event: "message_stop" },
          ]);
        }
        return anthropicSseResponse([
          {
            data: {
              message: {
                usage: { input_tokens: 250, output_tokens: 0 },
              },
              type: "message_start",
            },
            event: "message_start",
          },
          {
            data: {
              content_block: { text: "", type: "text" },
              index: 0,
              type: "content_block_start",
            },
            event: "content_block_start",
          },
          {
            data: {
              delta: {
                text: "I inspected the quarterly chart image returned by MCP.",
                type: "text_delta",
              },
              index: 0,
              type: "content_block_delta",
            },
            event: "content_block_delta",
          },
          {
            data: { index: 0, type: "content_block_stop" },
            event: "content_block_stop",
          },
          {
            data: {
              delta: { stop_reason: "end_turn" },
              type: "message_delta",
              usage: { output_tokens: 30 },
            },
            event: "message_delta",
          },
          { data: { type: "message_stop" }, event: "message_stop" },
        ]);
      }

      if (call.url === "https://api.deepseek.com/chat/completions") {
        const deepseekCount = harness.calls.filter(
          (entry) => entry.url === "https://api.deepseek.com/chat/completions",
        ).length;
        if (deepseekCount === 1) {
          return toolCallReplyResponse(
            call.body.model ?? "deepseek-v4-flash",
            "call_ds_mcp_chart_1",
            "mcp.rich.capture_chart",
            {},
          );
        }
        return textReplyResponse(
          call.body.model ?? "deepseek-v4-flash",
          "DeepSeek received the text summary without raw image blocks.",
        );
      }

      throw new Error(`Unexpected provider URL: ${call.url}`);
    },
  });

  try {
    const added = hub.add({
      args: [
        join(process.cwd(), "tests-main", "fixtures", "mcp-rich-server.mjs"),
      ],
      command: process.execPath,
      name: "Rich",
      transport: "stdio",
    });
    await hub.test(added.id);
    const mcpTools = await hub.tools(approvingGate, 24_000);
    const captureChart = mcpTools.find(
      (tool) => tool.name === "mcp.rich.capture_chart",
    );
    assert.ok(captureChart, "mcp.rich.capture_chart should be registered");

    await harness.runtime.configureProvider(
      "anthropic",
      "sk-ant-test-anthropic-key-1234567890",
    );
    await harness.runtime.configureDeepSeek("sk-test-deepseek-key-1234567890");
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "anthropic",
    });
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "deepseek",
    });

    // 1. Vision route (Claude Sonnet 5.6) receives the MCP tool's image block in Round 2.
    const visionConv = harness.runtime.reserveAttachmentConversation();
    const visionResult = await collectChat(
      harness.runtime,
      {
        conversationId: visionConv,
        modelId: "claude-sonnet-5-6",
        prompt: "Capture and inspect the quarterly chart.",
        routeId: "anthropic",
      },
      { tools: [captureChart] },
    );
    assert.match(visionResult.text, /inspected the quarterly chart image/u);
    const anthropicCalls = harness.calls.filter(
      (call) => call.url === "https://api.anthropic.com/v1/messages",
    );
    assert.equal(anthropicCalls.length, 2);
    const round2ToolResults = (anthropicCalls[1]?.body.messages ?? []).flatMap(
      (message) => {
        const content = message["content"];
        return Array.isArray(content)
          ? content.filter(
              (block): block is Record<string, unknown> =>
                typeof block === "object" &&
                block !== null &&
                (block as Record<string, unknown>)["type"] === "tool_result",
            )
          : [];
      },
    );
    assert.equal(round2ToolResults.length, 1);
    const toolResultContent = round2ToolResults[0]?.["content"];
    assert.ok(
      Array.isArray(toolResultContent),
      "vision route should forward multimodal tool_result content blocks",
    );
    const imageBlock = toolResultContent.find(
      (block): block is Record<string, unknown> =>
        typeof block === "object" &&
        block !== null &&
        (block as Record<string, unknown>)["type"] === "image",
    );
    assert.ok(
      imageBlock,
      "MCP chart image must reach Anthropic tool_result on vision route",
    );
    const imageSource = imageBlock["source"] as
      Record<string, unknown> | undefined;
    assert.equal(imageSource?.["type"], "base64");
    assert.equal(imageSource?.["media_type"], "image/png");

    // 2. Non-vision route (DeepSeek V4 Pro) sets supportsVision: false and omits image blocks cleanly.
    const nonVisionConv = harness.runtime.reserveAttachmentConversation();
    const nonVisionResult = await collectChat(
      harness.runtime,
      {
        conversationId: nonVisionConv,
        modelId: "deepseek-v4-pro",
        prompt: "Capture the quarterly chart.",
        routeId: "deepseek",
      },
      { tools: [captureChart] },
    );
    assert.match(nonVisionResult.text, /text summary without raw image/u);
    const deepseekCalls = harness.calls.filter(
      (call) =>
        call.url === "https://api.deepseek.com/chat/completions" &&
        call.body.model === "deepseek-v4-pro",
    );
    assert.equal(deepseekCalls.length, 2);
    // DeepSeek's other model can see, so it describes the picture instead.
    assert.match(
      JSON.stringify(deepseekCalls[1]?.body.messages ?? []),
      /description written by deepseek-flash/u,
    );
    assert.doesNotMatch(
      JSON.stringify(deepseekCalls[1]?.body.messages ?? []),
      /data:image\/png;base64,/u,
      "non-vision route must omit raw tool-result image data URLs",
    );
  } finally {
    await hub.close();
    harness.cleanup();
  }
});

test("allmodels built-in provider works on explicit manual selection and is excluded from Auto and background routing", async () => {
  const harness = await createRuntimeHarness();
  try {
    await harness.runtime.configureProvider(
      "allmodels",
      "sk-test-allmodels-key-1234567890",
    );

    const routeTable = await harness.runtime.getRouteTableState();
    assert.equal(
      routeTable.models.some((entry) => entry.providerId === "allmodels"),
      false,
      "manual-only allmodels must not appear in Auto route-table choices",
    );

    const autoConv = harness.runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(harness.runtime, {
        conversationId: autoConv,
        prompt: "Hello auto.",
        routeId: "auto",
      }),
      /No approved provider route is configured|not eligible/u,
    );
    assert.equal(harness.calls.length, 0);

    const manualConv = harness.runtime.reserveAttachmentConversation();
    const manualResult = await collectChat(
      harness.runtime,
      {
        conversationId: manualConv,
        modelId: "deepseek/deepseek-v4.1-flash-abliterated",
        prompt: "Hello abliterated.",
        routeId: "allmodels",
      },
      { tools: [confidentialProbeTool("probe.ping")] },
    );
    assert.match(manualResult.text, /Answered by/u);
    assert.equal(
      harness.calls.at(-1)?.url,
      "https://api.allmodels.io/oai/chat/completions",
    );
    assert.equal(
      harness.calls.at(-1)?.body.model,
      "deepseek/deepseek-v4.1-flash-abliterated",
    );

    await harness.runtime.configureProvider(
      "deepseek",
      "sk-test-deepseek-key-1234567890",
    );
    const autoWithSecondProvider = await collectChat(harness.runtime, {
      conversationId: harness.runtime.reserveAttachmentConversation(),
      prompt: "Pick another route automatically.",
      routeId: "auto",
    });
    assert.match(autoWithSecondProvider.text, /Answered by/u);
    assert.equal(
      harness.calls.at(-1)?.url,
      "https://api.deepseek.com/chat/completions",
    );

    const bgOutcome = await harness.runtime.completeInBackground({
      classification: "internal",
      maxCompletionTokens: 256,
      purpose: "checkpoint",
      system: "Summarise.",
      user: "Recent notes.",
    });
    assert.ok(bgOutcome);
    assert.equal(
      harness.calls.at(-1)?.url,
      "https://api.deepseek.com/chat/completions",
    );
  } finally {
    harness.cleanup();
  }
});

test("FounderDesktopRuntime passively records Model Scorecard outcomes and supports reset", async () => {
  const harness = await createRuntimeHarness({
    respond: (call) => {
      if (call.url === "https://api.deepseek.com/chat/completions") {
        return new Response("upstream failure", { status: 503 });
      }
      return textReplyResponse(
        call.body.model ?? "test-model",
        "Scorecard reply OK.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "sk-test-deepseek-key-1234567890",
    );
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    assert.deepEqual(harness.runtime.getModelScorecard(), []);

    // First turn succeeds on OpenAI explicitly.
    const okResult = await collectChat(harness.runtime, {
      conversationId: harness.runtime.reserveAttachmentConversation(),
      prompt: "Reply with OK.",
      routeId: "openai",
    });
    assert.match(okResult.text, /Scorecard reply OK/u);

    const afterSuccess = harness.runtime.getModelScorecard();
    const openaiRow = afterSuccess.find((row) => row.providerId === "openai");
    assert.ok(openaiRow, "expected openai scorecard row");
    assert.equal(openaiRow.requests, 1);
    assert.equal(openaiRow.reliabilityPct, 100);

    // Second turn pins DeepSeek for quick tasks so Auto tries DeepSeek first
    // (503 failure) and fails over to OpenAI (retry + success).
    await harness.runtime.setRouteTable({
      quick: { model: "deepseek-flash", providerId: "deepseek" },
    });
    const failoverResult = await collectChat(harness.runtime, {
      conversationId: harness.runtime.reserveAttachmentConversation(),
      prompt: "Say hello via DeepSeek.",
      routeId: "auto",
    });
    assert.match(failoverResult.text, /Scorecard reply OK/u);

    const afterFailover = harness.runtime.getModelScorecard();
    const deepseekRow = afterFailover.find(
      (row) => row.providerId === "deepseek",
    );
    assert.ok(deepseekRow, "expected deepseek scorecard row after failure");
    assert.ok(deepseekRow.requests >= 1);
    assert.ok(deepseekRow.retries >= 1);
    assert.equal(deepseekRow.reliabilityPct, 0);

    const totalOpenAiRequests = afterFailover
      .filter((row) => row.providerId === "openai")
      .reduce((sum, row) => sum + row.requests, 0);
    assert.equal(totalOpenAiRequests, 2);

    // Reset clears the scorecard completely.
    harness.runtime.resetModelScorecard();
    assert.deepEqual(harness.runtime.getModelScorecard(), []);
  } finally {
    harness.cleanup();
  }
});

test("interrupted partial-output run recovers cleanly and immediate Retry succeeds without prior_loop_pending", async () => {
  let attempt = 0;
  const harness = await createRuntimeHarness({
    respond: (call) => {
      attempt += 1;
      if (attempt === 1) {
        // Stream a partial chunk then abruptly end without a terminal marker,
        // simulating a mid-stream interruption with saved partial output.
        const partial = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: "Partial output before drop",
                  role: "assistant",
                },
                finish_reason: null,
              },
            ],
            model: call.body.model ?? "gpt-6.3-astra",
          })}\n\n`,
        ].join("");
        return new Response(partial, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        });
      }
      if (attempt === 4) {
        // Emit one delta chunk then hang open so consumer early-break cancels mid-stream.
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        content: "Partial chunk before cancel",
                        role: "assistant",
                      },
                      finish_reason: null,
                    },
                  ],
                  model: call.body.model ?? "gpt-6.3-astra",
                })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        });
      }
      return textReplyResponse(
        call.body.model ?? "gpt-6.3-astra",
        "Recovered cleanly on immediate Retry.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    const conversationId = harness.runtime.reserveAttachmentConversation();
    const execution = harness.runtime.prepareChatExecution({
      conversationId,
      prompt: "Explain the deployment checklist.",
      routeId: "openai",
    });

    // Attempt 1 fails mid-stream after yielding partial output.
    let partialSeen = "";
    await assert.rejects(async () => {
      for await (const event of harness.runtime.streamChat(
        {
          conversationId,
          prompt: "Explain the deployment checklist.",
          routeId: "openai",
        },
        async () => [],
        { execution },
      )) {
        if (event.type === "chat.delta" && event.content) {
          partialSeen += event.content;
        }
      }
    });
    assert.match(partialSeen, /Partial output before drop/u);
    harness.runtime.settleChatExecution(
      execution,
      "failed",
      "chat_runtime_failed",
    );

    // Simulate a restart recovery pass as well.
    harness.runtime.recoverInterruptedChatRuns();

    // Immediate Retry MUST succeed with ZERO prior_loop_pending wedge!
    const retry = harness.runtime.prepareChatRetry(execution.runId);
    let retryText = "";
    for await (const event of harness.runtime.streamChat(
      retry.input,
      async () => [],
      { execution: retry.execution },
    )) {
      if (event.type === "chat.delta" && event.content) {
        retryText += event.content;
      }
    }
    assert.match(retryText, /Recovered cleanly on immediate Retry/u);

    // Follow-up turn in the same conversation also succeeds cleanly.
    const followUp = await collectChat(harness.runtime, {
      conversationId,
      prompt: "Thanks, one more question.",
      routeId: "openai",
    });
    assert.match(followUp.text, /Recovered cleanly on immediate Retry/u);

    // Early consumer break (generator .return() mid-stream) MUST also finalize
    // the durable chat-loop ledger so immediate Retry never hits prior_loop_pending.
    const breakExec = harness.runtime.prepareChatExecution({
      conversationId,
      prompt: "Stream that gets broken early.",
      routeId: "openai",
    });
    const breakAbort = new AbortController();
    for await (const event of harness.runtime.streamChat(
      {
        conversationId,
        prompt: "Stream that gets broken early.",
        routeId: "openai",
      },
      async () => [],
      { execution: breakExec, signal: breakAbort.signal },
    )) {
      if (event.type === "chat.delta") {
        breakAbort.abort();
        break;
      }
    }
    harness.runtime.settleChatExecution(breakExec, "cancelled", "cancelled");
    const retryAfterBreak = harness.runtime.prepareChatRetry(breakExec.runId);
    let afterBreakText = "";
    for await (const event of harness.runtime.streamChat(
      retryAfterBreak.input,
      async () => [],
      { execution: retryAfterBreak.execution },
    )) {
      if (event.type === "chat.delta" && event.content) {
        afterBreakText += event.content;
      }
    }
    assert.match(afterBreakText, /Recovered cleanly on immediate Retry/u);
  } finally {
    harness.cleanup();
  }
});

test("importCompanionAttachment + attached images explain Confidential/vision requirements instead of silently dropping images", async () => {
  const TINY_PNG_BYTES = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
    "base64",
  );
  const harness = await createRuntimeHarness();
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-openai-test-key-12345678901234567890",
    );
    const imported = await harness.runtime.importCompanionAttachment({
      bytes: TINY_PNG_BYTES,
      displayName: "photo.png",
    });
    assert.ok(imported.conversationId);
    assert.equal(imported.file.mediaType, "image/png");
    assert.doesNotThrow(() =>
      harness.runtime.assertCompanionAttachments(imported.conversationId, [
        imported.file.fileId,
      ]),
    );
    assert.throws(
      () =>
        harness.runtime.assertCompanionAttachments("conversation_other", [
          imported.file.fileId,
        ]),
      /not available in this conversation and project/u,
    );
    assert.throws(
      () =>
        harness.runtime.assertCompanionAttachments(imported.conversationId, [
          "missing_file",
        ]),
      /not available in this conversation and project/u,
    );

    // 1. With Confidential Cloud turned off for OpenAI, streamChat refuses cleanly instead of dropping the image.
    await harness.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });
    await assert.rejects(
      () =>
        collectChat(harness.runtime, {
          conversationId: imported.conversationId,
          prompt: "What is in this photo?",
          routeId: "openai",
        }),
      /may see private files yet/u,
    );

    // 2. Enabling Confidential Cloud lets the vision route receive the uploaded image.
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const result = await collectChat(harness.runtime, {
      conversationId: imported.conversationId,
      prompt: "What is in this photo?",
      routeId: "openai",
    });
    assert.ok(result.text.length > 0);
    assert.ok(
      harness.calls.some(
        (call) =>
          call.url.includes("openai.com") &&
          JSON.stringify(call.body).includes("image/png"),
      ),
      "vision route should receive the uploaded image once Confidential Cloud is enabled",
    );
  } finally {
    harness.cleanup();
  }
});

test("live provider model refresh & default model persistence survive restart and never expose keys", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-live-provider-models-"));
  const googleKey = "AIzaSyLiveDiscoveryKeyNeverLeak12345";
  const openAiKey = "sk-openai-live-discovery-never-leak-12345";

  const mockCatalogueFetch: FetchImplementation = async (input, init) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    if (init?.headers && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
    }
    assert.equal(
      url.includes(googleKey),
      false,
      "Google key must never be in URL",
    );
    assert.equal(
      url.includes(openAiKey),
      false,
      "OpenAI key must never be in URL",
    );

    if (url === "https://generativelanguage.googleapis.com/v1beta/models") {
      assert.equal(headers["x-goog-api-key"], googleKey);
      return new Response(
        JSON.stringify({
          models: [
            {
              displayName: "Gemini 2.5 Pro",
              name: "models/gemini-4-neon",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              displayName: "Gemini 2.5 Flash Exp",
              name: "models/gemini-3.8-flash-exp",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              displayName: "Embedding 001",
              name: "models/embedding-001",
              supportedGenerationMethods: ["embedContent"],
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url === "https://api.openai.com/v1/models") {
      assert.equal(headers["authorization"], `Bearer ${openAiKey}`);
      return new Response(
        JSON.stringify({
          data: [
            { id: "gpt-5.3-codex" },
            { id: "text-embedding-3-small" },
            { id: "dall-e-3" },
          ],
        }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected discovery URL: ${url}`);
  };

  let runtime1: FounderDesktopRuntime | undefined;
  let runtime2: FounderDesktopRuntime | undefined;
  try {
    runtime1 = await FounderDesktopRuntime.create(
      directory,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        modelCatalogueFetch: mockCatalogueFetch,
        now: () => Date.parse("2026-12-02T16:00:00.000Z"),
      },
    );

    await runtime1.configureProvider("google", googleKey);
    await runtime1.configureProvider("openai", openAiKey);

    const afterGoogleRefresh = await runtime1.refreshProviderModels("google");
    const googleProfile = afterGoogleRefresh.profiles.find(
      (p) => p.id === "google",
    );
    assert.ok(googleProfile);
    assert.equal(googleProfile.modelsFetchedAt, "2026-12-02T16:00:00.000Z");
    assert.ok(googleProfile.models.includes("gemini-3.8-flash-exp"));
    assert.equal(googleProfile.models.includes("embedding-001"), false);
    // A built-in model Google no longer lists is retired, so it is gone.
    assert.equal(googleProfile.models.includes("gemini-3.8-flash"), false);
    assert.equal(googleProfile.model, "gemini-4-neon");

    // Refresh all configured credentialed providers
    const afterAllRefresh = await runtime1.refreshProviderModels();
    const openAiProfile = afterAllRefresh.profiles.find(
      (p) => p.id === "openai",
    );
    assert.ok(openAiProfile?.models.includes("gpt-5.3-codex"));
    assert.equal(
      openAiProfile?.models.includes("text-embedding-3-small"),
      false,
    );

    // Persist discovered model as default
    const withDefault = await runtime1.setProviderDefaultModel({
      model: "gemini-3.8-flash-exp",
      providerId: "google",
    });
    const updatedGoogle = withDefault.profiles.find((p) => p.id === "google");
    assert.equal(updatedGoogle?.configuredDefaultModel, "gemini-3.8-flash-exp");
    assert.equal(updatedGoogle?.model, "gemini-3.8-flash-exp");
    assert.equal(updatedGoogle?.models[0], "gemini-3.8-flash-exp");

    // Verify API keys never appear in serialized provider state
    const serialized = JSON.stringify(withDefault);
    assert.equal(serialized.includes(googleKey), false);
    assert.equal(serialized.includes(openAiKey), false);

    await assert.rejects(
      runtime1.setProviderDefaultModel({
        model: "unapproved-model-999",
        providerId: "google",
      }),
      /not an available model/u,
    );

    runtime1.close();
    runtime1 = undefined;

    // Restart runtime on same userDataDirectory -> persisted discovered models + default survive
    runtime2 = await FounderDesktopRuntime.create(
      directory,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        modelCatalogueFetch: mockCatalogueFetch,
      },
    );
    const restored = await runtime2.getProviderState();
    const restoredGoogle = restored.profiles.find((p) => p.id === "google");
    assert.equal(
      restoredGoogle?.configuredDefaultModel,
      "gemini-3.8-flash-exp",
    );
    assert.equal(restoredGoogle?.model, "gemini-3.8-flash-exp");
    assert.equal(restoredGoogle?.modelsFetchedAt, "2026-12-02T16:00:00.000Z");
    assert.ok(restoredGoogle?.models.includes("gemini-3.8-flash-exp"));
  } finally {
    runtime1?.close();
    runtime2?.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Orchestrate role routes persist, clear on null/omitted, and strictly keep restricted data local", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-orchestrate-routes-"));
  let runtime: FounderDesktopRuntime | undefined;
  try {
    runtime = await FounderDesktopRuntime.create(
      directory,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            digest: "sha256:qwen38b",
            modifiedAt: "2026-12-02T12:00:00.000Z",
            name: "qwen3:8b",
            sizeBytes: 4_000_000_000,
          },
        ],
        encryption: testEncryption,
      },
    );

    await runtime.configureProvider("openai", "sk-test-openai-orch-1234567890");
    await runtime.configureProvider("anthropic", "sk-ant-test-orch-1234567890");

    const initial = await runtime.getOrchestrationRoutesState();
    assert.deepEqual(initial.routes, {});
    assert.equal(initial.allowUnknownPricedModels, true);
    assert.deepEqual(initial.allowUnknownPricedProviders, []);
    const blocked = await runtime.setUnknownPricedOrchestration(false);
    assert.equal(blocked.allowUnknownPricedModels, false);
    const allowed = await runtime.setUnknownPricedOrchestration(true);
    assert.equal(allowed.allowUnknownPricedModels, true);
    const perProviderAllowed =
      await runtime.setUnknownPricedOrchestrationProviders([
        "OpenRouter",
        "deepseek",
        "openrouter",
      ]);
    assert.deepEqual(perProviderAllowed.allowUnknownPricedProviders, [
      "deepseek",
      "openrouter",
    ]);
    assert.deepEqual(
      (await runtime.getOrchestrationRoutesState()).allowUnknownPricedProviders,
      ["deepseek", "openrouter"],
    );
    await assert.rejects(
      () =>
        runtime!.setUnknownPricedOrchestrationProviders("openrouter" as never),
      /list of provider IDs/iu,
    );
    await assert.rejects(
      () => runtime!.setUnknownPricedOrchestrationProviders(["bad provider"]),
      /invalid/iu,
    );
    const perProviderCleared =
      await runtime.setUnknownPricedOrchestrationProviders([]);
    assert.deepEqual(perProviderCleared.allowUnknownPricedProviders, []);
    assert.ok(
      initial.models.some(
        (m) => m.providerId === "openai" && m.model === "gpt-6.2-sol",
      ),
    );
    assert.ok(
      initial.models.some(
        (m) => m.providerId === "ollama" && m.model === "qwen3:8b",
      ),
    );

    const saved = await runtime.setOrchestrationRoutes({
      architect: { model: "claude-sonnet-5-6", providerId: "anthropic" },
      background: { model: "qwen3:8b", providerId: "ollama" },
      cloudEscalation: { model: "gpt-6.2-sol", providerId: "openai" },
      localWorker: { model: "qwen3:8b", providerId: "ollama" },
      reviewer: { model: "gpt-6.2-sol", providerId: "openai" },
    });
    assert.deepEqual(saved.routes, {
      architect: { model: "claude-sonnet-5-6", providerId: "anthropic" },
      background: { model: "qwen3:8b", providerId: "ollama" },
      cloudEscalation: { model: "gpt-6.2-sol", providerId: "openai" },
      localWorker: { model: "qwen3:8b", providerId: "ollama" },
      reviewer: { model: "gpt-6.2-sol", providerId: "openai" },
    });

    // Clearing a role via null removes it cleanly
    const cleared = await runtime.setOrchestrationRoutes({
      architect: { model: "claude-opus-5-6", providerId: "anthropic" },
      cloudEscalation: null,
    });
    assert.deepEqual(cleared.routes, {
      architect: { model: "claude-opus-5-6", providerId: "anthropic" },
    });

    // Rejects unconfigured models
    await assert.rejects(
      runtime.setOrchestrationRoutes({
        architect: { model: "nonexistent-model", providerId: "openai" },
      }),
      /not one of your configured models/u,
    );

    // Restricted classification guard: even with cloud overrides for Architect and Cloud Escalation,
    // restricted data MUST stay 100% local and never allow cloud escalation!
    const restrictedSelection = selectOrchestrationRoutes({
      classification: "restricted",
      preferredArchitectRoute: {
        modelId: "claude-opus-5-6",
        providerId: "anthropic",
        routeId: "anthropic",
      },
      preferredCloudEscalationRoute: {
        modelId: "gpt-6.2-sol",
        providerId: "openai",
        routeId: "openai",
      },
      preferredLocalWorkerRoute: {
        modelId: "qwen3:8b",
        providerId: "ollama",
        routeId: "ollama",
      },
      providers: [
        ...BUILT_IN_FOUNDER_PROVIDERS.filter(
          (p) => p.id === "anthropic" || p.id === "openai",
        ),
        createOllamaProviderDefinition(["qwen3:8b"]),
      ],
    });
    assert.equal(restrictedSelection.architectRoute?.providerId, "ollama");
    assert.equal(restrictedSelection.localWorkerRoute?.providerId, "ollama");
    assert.equal(restrictedSelection.cloudEscalationRoute, undefined);
    assert.equal(restrictedSelection.allowCloudEscalation, false);
  } finally {
    runtime?.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("local Ollama chat raises wall-clock ceiling to 30m, strips tools in lean Ask mode, and keeps tools for Build and tool cues", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-local-ollama-lean-"));
  const capturedCalls: {
    readonly body: RecordedProviderCall["body"];
    readonly maxWallClockMs?: number;
    readonly url: string;
  }[] = [];

  let runtime: FounderDesktopRuntime | undefined;
  try {
    runtime = await FounderDesktopRuntime.create(
      directory,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({ policy }) => {
          const inner = createBoundedProviderAdapter({
            fetchImplementation: async (input, init) => {
              const url = String(input);
              const body = JSON.parse(
                String(init?.body ?? "{}"),
              ) as RecordedProviderCall["body"];
              capturedCalls.push({ body, url });
              return textReplyResponse(
                body.model ?? "qwen3:8b",
                "Local answer ok.",
              );
            },
            policy,
          });
          return {
            route: inner.route,
            async *stream(request, credentials, streamOptions) {
              const beforeLen = capturedCalls.length;
              for await (const ev of inner.stream(
                request,
                credentials,
                streamOptions,
              )) {
                if (capturedCalls.length > beforeLen) {
                  const last = capturedCalls[capturedCalls.length - 1]!;
                  capturedCalls[capturedCalls.length - 1] = {
                    ...last,
                    maxWallClockMs: streamOptions?.maxWallClockMs,
                  };
                }
                yield ev;
              }
            },
          };
        },
        createDuckDuckGoAdapter: () =>
          createDuckDuckGoAdapter(
            withoutExa(async () => new Response("<html></html>")),
          ),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            digest: "sha256:qwen38b",
            modifiedAt: "2026-12-02T12:00:00.000Z",
            name: "qwen3:8b",
            sizeBytes: 4_000_000_000,
          },
        ],
        encryption: testEncryption,
        probeOllamaModelCapabilities: async () => ({
          capabilities: ["completion", "tools"],
          hasToolsTemplate: true,
          supportsNativeTools: true,
        }),
      },
    );

    // 1. Lean Ask Q&A on local Ollama: NO tools attached, wall-clock raised >= 30m
    const askPlainConv = runtime.reserveAttachmentConversation();
    const askPlainResult = await collectChat(runtime, {
      chatMode: "ask",
      conversationId: askPlainConv,
      modelId: "qwen3:8b",
      prompt: "Explain how HTTP keep-alive works in plain English.",
      routeId: "ollama",
    });
    assert.match(askPlainResult.text, /Local answer ok/u);
    const askPlainCall = capturedCalls.at(-1);
    assert.ok(askPlainCall);
    assert.equal(
      askPlainCall.body.tools,
      undefined,
      "Plain Ask Q&A on Ollama must skip heavy tool schemas",
    );
    assert.ok(
      (askPlainCall.maxWallClockMs ?? 0) >= 29 * 60_000,
      `Expected >= 30m wall-clock budget for local Ollama, got ${askPlainCall.maxWallClockMs}`,
    );

    // 2. Ask mode on local Ollama WITH computer-control cue: keeps tools attached!
    const askComputerConv = runtime.reserveAttachmentConversation();
    await collectChat(runtime, {
      chatMode: "ask",
      conversationId: askComputerConv,
      modelId: "qwen3:8b",
      prompt: "Click the Submit button on screen.",
      routeId: "ollama",
    });
    const askComputerCall = capturedCalls.at(-1);
    assert.ok(
      Array.isArray(askComputerCall?.body.tools) &&
        askComputerCall.body.tools.length > 0,
      "Ask mode with computer-control cue must keep tools attached",
    );

    // 3. Build mode on local Ollama even with plain Q&A prompt: keeps tools attached!
    const buildPlainConv = runtime.reserveAttachmentConversation();
    await collectChat(runtime, {
      chatMode: "build",
      conversationId: buildPlainConv,
      modelId: "qwen3:8b",
      prompt: "Explain how HTTP keep-alive works in plain English.",
      routeId: "ollama",
    });
    const buildPlainCall = capturedCalls.at(-1);
    assert.ok(
      Array.isArray(buildPlainCall?.body.tools) &&
        buildPlainCall.body.tools.length > 0,
      "Build mode on Ollama must always keep tools attached",
    );

    // Cue helper unit assertions
    assert.equal(
      hasExplicitToolOrActionCue("What is the capital of France?"),
      false,
    );
    assert.equal(hasExplicitToolOrActionCue("Read src/app.ts"), true);
    assert.equal(
      hasExplicitToolOrActionCue(
        "Open the browser and navigate to https://example.com",
      ),
      true,
    );
    assert.equal(hasExplicitToolOrActionCue("Check my inbox for emails"), true);
    assert.equal(
      hasExplicitToolOrActionCue("Remember I prefer concise replies"),
      true,
    );
  } finally {
    runtime?.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Auto changes providers after payment-required and a pinned model stays pinned", async () => {
  const firstProviderByChat = new Map<string, string>();
  const harness = await createRuntimeHarness({
    respond: (call) => {
      const userText = JSON.stringify(call.body.messages ?? []);
      const key = userText.includes("pinned") ? "pinned" : "auto";
      const host = new URL(call.url).hostname;
      if (!firstProviderByChat.has(key)) firstProviderByChat.set(key, host);
      if (firstProviderByChat.get(key) === host)
        return new Response(null, { status: 402 });
      return textReplyResponse(
        call.body.model ?? "fixture",
        "The alternate provider answered.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "deepseek-fixture-key-01234567890",
    );
    await harness.runtime.configureProvider(
      "openrouter",
      "openrouter-fixture-key-01234567890",
    );
    const auto = await collectChat(harness.runtime, {
      conversationId: "conversation_quota_auto",
      prompt: "Say hello!",
      routeId: "auto",
      chatMode: "ask",
    });
    assert.match(auto.text, /alternate provider/u);
    assert.equal(
      new Set(harness.calls.map((call) => new URL(call.url).hostname)).size,
      2,
    );

    const beforePinned = harness.calls.length;
    await assert.rejects(() =>
      collectChat(harness.runtime, {
        conversationId: "conversation_quota_pinned",
        prompt: "Say hello from the pinned model.",
        chatMode: "ask",
        routeId: "deepseek",
      }),
    );
    const pinnedCalls = harness.calls.slice(beforePinned);
    assert.ok(pinnedCalls.length > 0);
    assert.ok(
      pinnedCalls.every(
        ({ url }) => new URL(url).hostname === "api.deepseek.com",
      ),
    );
  } finally {
    harness.cleanup();
  }
});

test("a Teyrin plan's models answer chats, and its licence goes only to its service", async () => {
  const LICENCE = "teyrin1.fixture.licence";
  let status = 200;
  let hasPlan = true;
  const harness = await createRuntimeHarness({
    respond: (call) =>
      status === 200
        ? textReplyResponse(call.body.model ?? "", "The plan answered.")
        : new Response(null, { status }),
  });
  try {
    harness.runtime.setPlanModels({
      current: () =>
        hasPlan
          ? {
              endpoint: "https://billing.example/v1/chat/completions",
              models: ["deepseek-v4.1-flash", "glm-5.3"],
            }
          : undefined,
      licence: async () => LICENCE,
    });
    const state = await harness.runtime.getProviderState();
    const plan = state.profiles.find(({ id }) => id === "teyrin");
    assert.equal(plan?.configured, true);
    assert.equal(plan?.requiresCredential, false);
    assert.deepEqual(
      plan?.modelEntries?.map(({ label }) => label),
      ["DeepSeek V4.1 Flash", "GLM-5.3"],
    );
    assert.doesNotMatch(JSON.stringify(state), /fixture\.licence/u);

    for (const [conversationId, route] of [
      ["conversation_plan_auto", { routeId: "auto" }],
      ["conversation_plan_glm", { modelId: "glm-5.3", routeId: "teyrin" }],
    ] as const) {
      const chat = await collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId,
        prompt: "Say hello!",
        ...route,
      });
      assert.match(chat.text, /The plan answered/u);
      assert.doesNotMatch(JSON.stringify(chat.events), /fixture\.licence/u);
    }
    assert.equal(harness.calls.at(-1)?.body.model, "glm-5.3");
    for (const call of harness.calls) {
      assert.equal(new URL(call.url).hostname, "billing.example");
      assert.equal(call.headers["authorization"], `Bearer ${LICENCE}`);
      assert.doesNotMatch(JSON.stringify(call.body), /fixture\.licence/u);
    }

    status = 402;
    await assert.rejects(() =>
      collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: "conversation_plan_used_up",
        prompt: "Say hello again!",
        routeId: "teyrin",
      }),
    );

    // Restricted content never leaves the computer, plan or not.
    status = 200;
    const before = harness.calls.length;
    await assert.rejects(() =>
      collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: "conversation_plan_restricted",
        prompt: "Summarise my private notes.",
        routeId: "teyrin",
        sensitivity: "restricted",
      }),
    );
    assert.equal(harness.calls.length, before);

    // The owner can keep confidential chats away from it, as from any cloud.
    await harness.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "teyrin",
    });
    await assert.rejects(() =>
      collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: "conversation_plan_confidential",
        prompt: "Summarise the board paper.",
        routeId: "teyrin",
        sensitivity: "confidential",
      }),
    );
    assert.equal(harness.calls.length, before);

    hasPlan = false;
    const ended = await harness.runtime.getProviderState();
    assert.equal(
      ended.profiles.some(({ id }) => id === "teyrin"),
      false,
    );

    // The plan makes pictures as well; the free models cannot.
    for (const [models, offered] of [
      [["glm-5.3"], true],
      [["glm-5.3-free"], false],
    ] as const) {
      harness.runtime.setPlanModels({
        current: () => ({
          endpoint: "https://billing.example/v1/chat/completions",
          models,
        }),
        licence: async () => LICENCE,
      });
      await collectChat(harness.runtime, {
        conversationId: `conversation_plan_picture_${offered}`,
        prompt: "Make a picture of a lighthouse at sunset",
        routeId: "teyrin",
      });
      assert.equal(
        JSON.stringify(harness.calls.at(-1)?.body).includes(
          "media__generate_image",
        ),
        offered,
        models[0],
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("DeepSeek, OpenRouter, AllModels and a Teyrin plan are asked the same way and show the same answer", async () => {
  const card = JSON.stringify({
    items: [
      { price: "£79.99", title: "Air fryer", url: "https://shop.example/one" },
      { price: "£50", title: "Made up", url: "https://nowhere.example/x" },
    ],
    schemaVersion: 1,
  });
  const seen: { answer: string; asked: string[]; effort: unknown }[] = [];
  for (const routeId of ["deepseek", "openrouter", "allmodels", "teyrin"]) {
    const harness = await createRuntimeHarness({
      duckDuckGoFetch: async () =>
        new Response(
          '<html><body><div class="result results_links web-result"><h2 class="result__title"><a class="result__a" href="https://shop.example/one">Air fryer</a></h2><a class="result__snippet" href="https://shop.example/one">Air fryer £79.99 in stock</a></div></body></html>',
          { headers: { "content-type": "text/html" } },
        ),
      fetchPublicResearchSource: async () => {
        throw new Error("The shop is closed to page readers.");
      },
      respond: (call, index) => {
        const model = call.body.model ?? "fixture";
        return index === 0
          ? toolCallReplyResponse(model, "call_search", "web__search", {
              query: "best air fryer under 100",
            })
          : textReplyResponse(
              model,
              `This one.\n\n\`\`\`teyrin-cards\n${card}\n\`\`\``,
            );
      },
    });
    try {
      if (routeId === "teyrin") {
        harness.runtime.setPlanModels({
          current: () => ({
            endpoint: "https://billing.example/v1/chat/completions",
            models: ["glm-5.3"],
          }),
          licence: async () => "teyrin1.fixture.licence",
        });
      } else {
        await harness.runtime.configureProvider(
          routeId,
          `${routeId}-fixture-key-01234567890`,
        );
      }
      const chat = await collectChat(
        harness.runtime,
        {
          conversationId: "conversation_same_everywhere",
          prompt: "Recommend an air fryer under £100",
          routeId,
        },
        { allowAutomaticWebSearch: true, confirmWebQuery: async () => true },
      );
      const completed = chat.events.findLast(
        (event) => (event as { type?: string }).type === "chat.completed",
      ) as { content?: string } | undefined;
      const first = harness.calls[0]!.body as unknown as {
        messages: { content: string | { text: string }[]; role: string }[];
        reasoning?: { effort?: string };
        reasoning_effort?: string;
        tools: { function: { name: string } }[];
      };
      assert.equal(harness.calls.length, 2, routeId);
      seen.push({
        answer: completed?.content ?? "",
        asked: [
          ...first.messages.map(
            ({ content, role }) =>
              `${role}: ${typeof content === "string" ? content : content.map(({ text }) => text).join("\n")}`,
          ),
          // OpenRouter and the plan make pictures too; the others have none.
          ...first.tools
            .map((tool) => tool.function.name)
            .filter((name) => name !== "media__generate_image"),
        ],
        effort: first.reasoning_effort ?? first.reasoning?.effort,
      });
    } finally {
      harness.cleanup();
    }
  }
  assert.match(seen[0]!.answer, /https:\/\/shop\.example\/one/u);
  assert.doesNotMatch(seen[0]!.answer, /nowhere\.example/u);
  assert.ok(seen[0]!.asked.includes("web__search"));
  const minute = /\bat \d\d:\d\d\b/gu;
  for (const other of seen.slice(1)) {
    assert.equal(other.answer, seen[0]!.answer);
    assert.equal(other.effort, seen[0]!.effort);
    assert.deepEqual(
      other.asked.map((text) => text.replace(minute, "now")),
      seen[0]!.asked.map((text) => text.replace(minute, "now")),
    );
  }
});

test("general collection cards receive Teyrin-resolved photos in the real chat path", async (t) => {
  const card = JSON.stringify({
    kind: "collection",
    title: "Sweet snacks",
    items: [
      {
        title: "Apple slices with yoghurt",
        subtitle: "Fresh, crunchy and easy to prepare",
        details: [
          "Ingredients: apple and plain yoghurt",
          "Method: slice and serve",
        ],
        imageQuery: "apple slices yoghurt",
        image: {
          alt: "Injected",
          url: "https://upload.wikimedia.org/injected.png",
        },
      },
    ],
  });
  const harness = await createRuntimeHarness({
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "fixture",
        `Here are some ideas.\n\n\`\`\`teyrin-cards\n${card}\n\`\`\``,
      ),
  });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json" },
      });
    if (
      url.hostname === "en.wikipedia.org" &&
      url.searchParams.get("list") === "search"
    ) {
      return json({ query: { search: [{ title: "Apple" }] } });
    }
    if (
      url.hostname === "en.wikipedia.org" &&
      url.searchParams.get("prop")?.includes("pageimages")
    ) {
      return json({
        query: {
          pages: {
            "1": {
              title: "Apple",
              description: "Fruit",
              fullurl: "https://en.wikipedia.org/wiki/Apple",
              thumbnail: { source: "https://upload.wikimedia.org/apple.png" },
              images: [],
            },
          },
        },
      });
    }
    throw new Error(`Unexpected test fetch: ${url}`);
  });
  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "deepseek-fixture-key-01234567890",
    );
    const chat = await collectChat(harness.runtime, {
      conversationId: "conversation_general_collection",
      prompt: "Suggest some healthy snacks for kids",
      routeId: "deepseek",
    });
    const completed = chat.events.findLast(
      (event) => (event as { type?: string }).type === "chat.completed",
    ) as { content?: string } | undefined;
    assert.match(
      completed?.content ?? "",
      /https:\/\/upload\.wikimedia\.org\/apple\.png/u,
    );
    assert.match(
      completed?.content ?? "",
      /Ingredients: apple and plain yoghurt/u,
    );
    assert.doesNotMatch(completed?.content ?? "", /injected\.png|imageQuery/u);
    assert.match(completed?.content ?? "", /"schemaVersion":1/u);
  } finally {
    harness.cleanup();
  }
});

test("a General chat can discover and read a connected GitHub roadmap without a local folder", async () => {
  const harness = await createRuntimeHarness({
    respond: (call, index) => {
      const model = call.body.model ?? "fixture";
      if (index === 0)
        return toolCallReplyResponse(
          model,
          "repo-lookup",
          "github__find_repositories",
          { query: "ClearGap" },
        );
      if (index === 1)
        return toolCallReplyResponse(
          model,
          "roadmap-read",
          "github__read_file",
          { repository: "team/ClearGap", path: "ROADMAP.md" },
        );
      assert.match(JSON.stringify(call.body.messages), /Offline reporting/u);
      return textReplyResponse(
        model,
        "ClearGap's roadmap includes Offline reporting.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "deepseek-fixture-key-01234567890",
    );
    const reads: unknown[] = [];
    const result = await collectChat(
      harness.runtime,
      {
        conversationId: "conversation_roadmap",
        chatMode: "ask",
        codeWorkspaceId: null,
        prompt: "Read the latest ClearGap roadmap",
        routeId: "deepseek",
      },
      {
        approveWrite: async () =>
          assert.fail("Reading a roadmap does not require a GitHub write"),
        services: {
          github: {
            comment: async () => assert.fail("Read only"),
            createIssue: async () => assert.fail("Read only"),
            listPullRequests: async () => [],
            searchCode: async () => [],
            findRepositories: async (query) => {
              reads.push(query);
              return [
                {
                  id: "team/ClearGap",
                  title: "team/ClearGap",
                  content: "team/ClearGap",
                },
              ];
            },
            readFile: async (input) => {
              reads.push(input);
              return {
                id: "team/ClearGap/ROADMAP.md",
                title: "ROADMAP.md",
                content: "# Offline reporting",
                url: "https://github.com/team/ClearGap/blob/main/ROADMAP.md",
              };
            },
          },
        },
      },
    );
    assert.match(result.text, /Offline reporting/u);
    assert.deepEqual(reads, [
      "ClearGap",
      { repository: "team/ClearGap", path: "ROADMAP.md" },
    ]);
    const offered = harness.calls[0]?.body.tools?.map(
      (tool) => tool.function?.name ?? tool.name,
    );
    assert.ok(offered?.includes("github__read_file"));
    assert.equal(
      offered?.some((name) => name?.startsWith("code__")),
      false,
    );
  } finally {
    harness.cleanup();
  }
});

test("Local only stops Auto chat before dispatch when only cloud models are configured", async () => {
  const harness = await createRuntimeHarness();
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.setRoutingPreset("local_only");
    await assert.rejects(
      collectChat(harness.runtime, {
        conversationId: harness.runtime.reserveAttachmentConversation(),
        prompt: "Say hello",
        routeId: "auto",
      }),
      /Local only needs an available on-device model/u,
    );
    assert.equal(harness.calls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("Ollama /api/ps probe enforces strict loopback origins and fails gracefully", async () => {
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin(undefined),
    "http://127.0.0.1:11434",
  );
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("http://localhost:11435"),
    "http://localhost:11435",
  );
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("http://[::1]:11434"),
    "http://[::1]:11434",
  );
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("192.168.1.10:11434"),
    undefined,
  );
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("http://evil.example.com:11434"),
    undefined,
  );
  assert.equal(resolveStrictLoopbackOllamaPsOrigin("0.0.0.0:11434"), undefined);
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("https://127.0.0.1:11434"),
    undefined,
  );
  assert.equal(
    resolveStrictLoopbackOllamaPsOrigin("http://user:pass@127.0.0.1:11434"),
    undefined,
  );

  let fetchCalls = 0;
  const blockedResult = await probeOllamaLoadedModels({
    fetchImplementation: async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    },
    host: "http://evil.example.com:11434",
  });
  assert.deepEqual(blockedResult, []);
  assert.equal(fetchCalls, 0);

  const loaded = await probeOllamaLoadedModels({
    fetchImplementation: async (input) => {
      assert.equal(String(input), "http://127.0.0.1:11434/api/ps");
      return new Response(
        JSON.stringify({
          models: [
            {
              expires_at: "2026-12-06T07:00:00.000Z",
              name: "qwen3:8b",
              size: 5_230_000_000,
              size_vram: 5_230_000_000,
            },
            { name: "../bad-model" },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
  });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.name, "qwen3:8b");
  assert.equal(loaded[0]?.sizeVramBytes, 5_230_000_000);

  const failedGracefully = await probeOllamaLoadedModels({
    fetchImplementation: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.deepEqual(failedGracefully, []);

  // Verify 5s TTL caching on rtProbeLoadedOllamaModels and soft quota pressure computation
  let probeCount = 0;
  let nowMs = Date.parse("2026-12-06T09:00:00.000Z");
  const { ModelScorecardStoreV1 } =
    await import("../src/main/model-scorecard.js");
  let persistedScorecard: Record<string, unknown> | undefined;
  const scorecardStore = new ModelScorecardStoreV1(
    {
      load: () => persistedScorecard,
      save: (value) => {
        persistedScorecard = value;
      },
    },
    () => new Date(nowMs),
  );
  scorecardStore.record({
    at: new Date(nowMs - 5 * 60_000).toISOString(),
    failureKind: "rate_limit",
    modelId: "claude-sonnet-5-6",
    outcome: "failure",
    providerId: "anthropic",
    taskKind: "coding",
  });
  scorecardStore.record({
    at: new Date(nowMs - 2 * 60_000).toISOString(),
    failureKind: "rate_limit",
    modelId: "claude-sonnet-5-6",
    outcome: "failure",
    providerId: "anthropic",
    taskKind: "coding",
  });

  const fakeCtx = {
    state: {
      localResources: {
        getSnapshot: () => ({ loadedModel: null }),
      },
      modelScorecard: scorecardStore,
      now: () => nowMs,
      ollamaLoadedModelsCache: undefined,
      resolveLoopbackOllamaOrigin: (raw: string | undefined) =>
        resolveStrictLoopbackOllamaPsOrigin(raw),
      usesCustomOllamaDiscovery: false,
    },
  } as unknown as Parameters<typeof rtProbeLoadedOllamaModels>[0];

  const stubFetch: typeof fetch = async () => {
    probeCount += 1;
    return new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }] }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  };
  const firstLoaded = await rtProbeLoadedOllamaModels(fakeCtx, {
    fetchImplementation: stubFetch,
  });
  assert.equal(firstLoaded.has("qwen3:8b"), true);
  assert.equal(probeCount, 1);

  // Within 5s TTL: returns cached result without calling fetch again
  nowMs += 2_000;
  const cachedLoaded = await rtProbeLoadedOllamaModels(fakeCtx, {
    fetchImplementation: stubFetch,
  });
  assert.equal(cachedLoaded.has("qwen3:8b"), true);
  assert.equal(probeCount, 1);

  // After 5s TTL expires: refreshes
  nowMs += 4_000;
  await rtProbeLoadedOllamaModels(fakeCtx, {
    fetchImplementation: stubFetch,
  });
  assert.equal(probeCount, 2);

  // Soft quota pressure reflects recent rate-limit failures for both route & provider
  const pressure = rtComputeQuotaPressure(fakeCtx);
  assert.ok((pressure.get("anthropic::claude-sonnet-5-6") ?? 0) > 0.5);
  assert.ok((pressure.get("anthropic") ?? 0) > 0.5);
});

test("setOrchestrationRoutes persists all 8 roles with engineId and reasoningEffort and preserves F01 restricted containment", async () => {
  const harness = await createRuntimeHarness({
    ollamaModels: [
      {
        digest: "sha256:qwen3-8b",
        modifiedAt: "2026-12-06T00:00:00.000Z",
        name: "qwen3:8b",
        sizeBytes: 5_230_000_000,
      },
    ],
  });
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.configureProvider(
      "deepseek",
      "deepseek-test-key-01234567890",
    );
    const initial = await harness.runtime.getOrchestrationRoutesState();
    const openaiModel = initial.models.find(
      (entry) => entry.providerId === "openai",
    )!;
    const deepseekModel = initial.models.find(
      (entry) => entry.providerId === "deepseek",
    )!;
    const ollamaModel = initial.models.find(
      (entry) => entry.providerId === "ollama",
    )!;
    assert.ok(openaiModel && deepseekModel && ollamaModel);

    const saved = await harness.runtime.setOrchestrationRoutes({
      architect: {
        engineId: "codex-cli",
        model: openaiModel.model,
        providerId: openaiModel.providerId,
        reasoningEffort: "xhigh",
      },
      background: {
        engineId: "native",
        model: ollamaModel.model,
        providerId: ollamaModel.providerId,
        reasoningEffort: "low",
      },
      cloudEscalation: {
        engineId: "native",
        model: openaiModel.model,
        providerId: openaiModel.providerId,
        reasoningEffort: "high",
      },
      localWorker: {
        engineId: "opencode",
        model: ollamaModel.model,
        providerId: ollamaModel.providerId,
        reasoningEffort: "medium",
      },
      repair: {
        engineId: "opencode",
        model: ollamaModel.model,
        providerId: ollamaModel.providerId,
        reasoningEffort: "high",
      },
      research: {
        engineId: "native",
        model: deepseekModel.model,
        providerId: deepseekModel.providerId,
        reasoningEffort: "default",
      },
      reviewer: {
        engineId: "claude-cli",
        model: deepseekModel.model,
        providerId: deepseekModel.providerId,
        reasoningEffort: "high",
      },
      specialist: {
        model: deepseekModel.model,
        providerId: deepseekModel.providerId,
      },
    });
    assert.equal(saved.routes.architect?.engineId, "codex-cli");
    assert.equal(saved.routes.architect?.reasoningEffort, "xhigh");
    assert.equal(saved.routes.localWorker?.engineId, "opencode");
    assert.equal(saved.routes.repair?.reasoningEffort, "high");
    assert.equal(saved.routes.specialist?.engineId, undefined);

    await assert.rejects(
      () =>
        harness.runtime.setOrchestrationRoutes({
          architect: {
            engineId: "unsupported-engine",
            model: openaiModel.model,
            providerId: openaiModel.providerId,
          },
        }),
      /engine/u,
    );
    await assert.rejects(
      () =>
        harness.runtime.setOrchestrationRoutes({
          architect: {
            model: openaiModel.model,
            providerId: openaiModel.providerId,
            reasoningEffort: "maximum",
          },
        }),
      /reasoning effort/u,
    );

    // F01 invariant: restricted content stays local-only even under maximum_quality preset
    await harness.runtime.setRoutingPreset("maximum_quality");
    const restrictedPreflight = await harness.runtime.preflightChat({
      prompt: "Here is my secret -----BEGIN " + "PRIVATE KEY----- ABC123",
      routeId: "auto",
      sensitivity: "restricted",
    });
    assert.equal(restrictedPreflight.classification, "restricted");
    assert.equal(restrictedPreflight.activeProviderId, "ollama");
  } finally {
    harness.cleanup();
  }
});

test("LocalResourceManagerV1.recommendLocalParallelism adapts to 16 GB RAM, swap pressure, heavy builds, and high-memory hosts", async () => {
  const manager16gb = new LocalResourceManagerV1({
    memoryInfo: () => ({
      freeBytes: 6 * 1024 ** 3,
      totalBytes: 16 * 1024 ** 3,
    }),
    platform: "darwin",
    runCommand: async (command) => {
      if (command === "memory_pressure") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: "System-wide memory free percentage: 45%",
        };
      }
      if (command === "sysctl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout:
            "vm.swapusage: total = 4096.00M  used = 512.00M  free = 3584.00M",
        };
      }
      return { exitCode: 0, stderr: "", stdout: "" };
    },
    unloadModel: async () => undefined,
  });

  try {
    await manager16gb.sampleMemoryPressure();
    const lease = await manager16gb.acquireModelLease({
      modelId: "qwen3:8b",
      providerId: "ollama",
    });
    const recNormal = manager16gb.recommendLocalParallelism({
      requestedConcurrency: 4,
    });
    assert.equal(recNormal.maxLocalConcurrent, 1);
    assert.equal(recNormal.pressureLevel, "normal");
    assert.equal(recNormal.highSwap, false);
    assert.equal(recNormal.heavyBuildActive, false);
    assert.equal(recNormal.loadedModelId, "qwen3:8b");
    assert.match(recNormal.reason, /qwen3:8b/u);

    const buildGuard = await manager16gb.prepareForHeavyBuild({
      cooldownMs: 0,
      kind: "xcode",
      label: "xcodebuild",
    });
    const recHeavy = manager16gb.recommendLocalParallelism();
    assert.equal(recHeavy.maxLocalConcurrent, 0);
    assert.equal(recHeavy.heavyBuildActive, true);
    buildGuard.releaseBuildGuard();
    await lease.release();
  } finally {
    manager16gb.dispose();
  }

  const manager64gb = new LocalResourceManagerV1({
    memoryInfo: () => ({
      freeBytes: 32 * 1024 ** 3,
      totalBytes: 64 * 1024 ** 3,
    }),
    platform: "linux",
    unloadModel: async () => undefined,
  });
  try {
    const recFull = manager64gb.recommendLocalParallelism({
      requestedConcurrency: 6,
    });
    assert.equal(recFull.maxLocalConcurrent, 3);
    const recClamped = manager64gb.recommendLocalParallelism({
      requestedConcurrency: 2,
    });
    assert.equal(recClamped.maxLocalConcurrent, 2);
  } finally {
    manager64gb.dispose();
  }
});

test("Confidential and Restricted Auto keep an oversized local Ollama model on low-RAM hosts when cloud providers are ineligible", async () => {
  // Use a model size that exceeds localChatModelBudgetBytes() on every host
  // (including 7 GB CPU-only CI runners and high-RAM Apple Silicon Macs) so
  // this test deterministically exercises the low-RAM confidential fallback.
  const oversizedBytes = 512 * 1024 ** 3;
  const harness = await createRuntimeHarness({
    ollamaModels: [
      {
        digest: "sha256:qwen3-oversized",
        modifiedAt: "2026-12-06T00:00:00.000Z",
        name: "qwen3:latest",
        sizeBytes: oversizedBytes,
      },
    ],
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "qwen3:latest",
        "Handled locally on Ollama despite exceeding Auto RAM budget.",
      ),
  });
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "openai",
    });

    const confidentialConv = harness.runtime.reserveAttachmentConversation();
    const confidentialResult = await collectChat(harness.runtime, {
      conversationId: confidentialConv,
      prompt: LARGE_PASTE_PROMPT,
      routeId: "auto",
    });
    assert.match(
      confidentialResult.text,
      /Handled locally on Ollama/u,
      "Confidential Auto must fall back to oversized local Ollama when cloud is blocked",
    );
    assert.equal(
      harness.calls[0]?.url,
      "http://127.0.0.1:11434/v1/chat/completions",
    );

    const restrictedConv = harness.runtime.reserveAttachmentConversation();
    const restrictedResult = await collectChat(harness.runtime, {
      conversationId: restrictedConv,
      prompt: "Keep this restricted secret local only.",
      routeId: "auto",
      sensitivity: "restricted",
    });
    assert.match(
      restrictedResult.text,
      /Handled locally on Ollama/u,
      "Restricted Auto must keep oversized local Ollama rather than failing",
    );
    assert.equal(
      harness.calls[1]?.url,
      "http://127.0.0.1:11434/v1/chat/completions",
    );
  } finally {
    harness.cleanup();
  }
});

test("Chat enforces rolling daily cap pre-dispatch, permits local Ollama $0 calls, and records provider_reported provenance for OpenRouter usage.cost", async () => {
  const harness = await createRuntimeHarness({
    ollamaModels: [
      {
        digest: "sha256:qwen3-local",
        modifiedAt: "2026-12-06T00:00:00.000Z",
        name: "qwen3:8b",
        sizeBytes: 5_000_000_000,
      },
    ],
    respond: (call) => {
      if (call.url.includes("openrouter.ai")) {
        return sseResponse(
          [
            {
              choices: [
                {
                  delta: { content: "OpenRouter answer.", role: "assistant" },
                  finish_reason: null,
                },
              ],
              model: call.body.model ?? "deepseek/deepseek-v4.1-flash-1214",
            },
            {
              choices: [{ delta: {}, finish_reason: "stop" }],
              model: call.body.model ?? "deepseek/deepseek-v4.1-flash-1214",
            },
          ],
          {
            completion_tokens: 15,
            cost: 0.12,
            prompt_tokens: 45,
            total_tokens: 60,
          } as unknown as {
            completion_tokens: number;
            prompt_tokens: number;
            total_tokens: number;
          },
        );
      }
      return textReplyResponse(
        call.body.model ?? "qwen3:8b",
        "Local Ollama answer.",
      );
    },
  });
  try {
    await harness.runtime.configureProvider(
      "openrouter",
      "sk-or-test-key-1234567890",
    );
    harness.runtime.setRollingSpendCaps({
      dailyUsdCents: 12, // $0.12 daily cap
      weeklyUsdCents: 1_000,
      monthlyUsdCents: 2_000,
    });
    assert.equal(harness.runtime.getRollingSpendCaps().dailyUsdCents, 12);

    // 1. First OpenRouter call runs and reports usage.cost = $0.12 -> provider_reported
    const conv1 = harness.runtime.reserveAttachmentConversation();
    const exec1 = harness.runtime.prepareChatExecution({
      conversationId: conv1,
      modelId: "deepseek/deepseek-v4.1-flash-1214",
      prompt: "First paid question.",
      routeId: "openrouter",
    });
    const first = await collectChat(
      harness.runtime,
      {
        conversationId: conv1,
        modelId: "deepseek/deepseek-v4.1-flash-1214",
        prompt: "First paid question.",
        routeId: "openrouter",
      },
      { execution: exec1 },
    );
    assert.match(first.text, /OpenRouter answer/u);
    const recorded = harness.runtime.usageForRun(exec1.runId);
    assert.equal(recorded?.costUsd, 0.12);
    assert.equal(recorded?.spendProvenance, "provider_reported");
    assert.equal(harness.runtime.getRollingSpendCaps().inFlightReservedUsd, 0);

    // 2. Second paid OpenRouter call is rejected pre-dispatch without hitting fetch!
    const callsBeforeBlocked = harness.calls.length;
    const conv2 = harness.runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectChat(harness.runtime, {
        conversationId: conv2,
        modelId: "deepseek/deepseek-v4.1-flash-1214",
        prompt: "Second paid question that exceeds daily cap.",
        routeId: "openrouter",
      }),
      /Daily enforced Teyrin spend limit/u,
    );
    assert.equal(
      harness.calls.length,
      callsBeforeBlocked,
      "rolling cap must reject before making a paid provider network call",
    );

    // 3. Local $0 Ollama call remains permitted even when daily cap is reached
    const conv3 = harness.runtime.reserveAttachmentConversation();
    const localResult = await collectChat(harness.runtime, {
      conversationId: conv3,
      modelId: "qwen3:8b",
      prompt: "Local question.",
      routeId: "ollama",
    });
    assert.match(localResult.text, /Local Ollama answer/u);
    assert.equal(harness.calls.length, callsBeforeBlocked + 1);
  } finally {
    harness.cleanup();
  }
});

test("Stage B external routing priors store AA key in safeStorage only, persist snapshots, and feed rtAvailableModels", async () => {
  const harness = await createRuntimeHarness();
  try {
    const aaKey = "aa-secret-key-never-in-status-999";
    // 1. Encrypting Artificial Analysis key stores envelope on disk and never leaks it in status view.
    const statusAfterKey = await harness.runtime.setArtificialAnalysisApiKey({
      apiKey: aaKey,
    });
    assert.equal(statusAfterKey.hasArtificialAnalysisKey, true);
    assert.equal(JSON.stringify(statusAfterKey).includes(aaKey), false);
    const encPath = join(
      harness.directory,
      "secure",
      "artificial-analysis-api-key.enc",
    );
    assert.equal(existsSync(encPath), true);
    assert.equal(
      readFileSync(encPath, "utf8"),
      aaKey,
      "written via safeStorage encryption mock",
    );

    // 2. Toggle enabled off/on persists and clears key cleanly when null is passed.
    const disabledStatus =
      await harness.runtime.setExternalRoutingPriorsEnabled({ enabled: false });
    assert.equal(disabledStatus.enabled, false);
    const enabledStatus = await harness.runtime.setExternalRoutingPriorsEnabled(
      { enabled: true },
    );
    assert.equal(enabledStatus.enabled, true);

    const clearedStatus = await harness.runtime.setArtificialAnalysisApiKey({
      apiKey: null,
    });
    assert.equal(clearedStatus.hasArtificialAnalysisKey, false);
    assert.equal(existsSync(encPath), false);

    // 3. Real LocalStateStore + FounderStateRepository -> rtAvailableModels attaches externalPrior
    // when enabled and omits it when disabled, feeding orderCandidates directly.
    const dbStore = new LocalStateStore({
      databasePath: join(harness.directory, "priors-routing-check.sqlite"),
      keyProvider: {
        getProfileKey: () => ({
          key: Buffer.alloc(32, 7),
          keyId: "test-priors-key",
        }),
      },
      profileId: "founder-alpha",
    });
    try {
      const founderRepo = new FounderStateRepository(dbStore, scope);
      founderRepo.saveExternalRoutingPriors({
        attribution:
          "OpenRouter Rankings Data API (CC BY 4.0) / Artificial Analysis Data API v2",
        entries: [
          {
            canonicalKey: "deepseek/deepseek-v4.1-flash-1214",
            codingIndex: 89,
            codingRank: 1,
            modelSlug: "deepseek-flash",
            providerSlug: "deepseek",
            sources: ["openrouter_rankings", "artificial_analysis"],
          },
        ],
        expiresAt: "2099-12-08T21:00:00.000Z",
        fetchedAt: new Date(Date.now()).toISOString(),
        schemaVersion: 1,
        sources: {
          artificialAnalysis: { count: 1, status: "ok" },
          openRouterRankings: { count: 1, status: "ok" },
        },
      });
      const fakeCtx = {
        runtime: harness.runtime,
        state: {
          encryption: testEncryption,
          founderState: founderRepo,
          modelCatalogue: undefined,
          now: () => Date.now(),
          secureDirectory: join(harness.directory, "secure"),
        },
      } as unknown as FounderRuntimeContext;
      const anthropicDef = BUILT_IN_FOUNDER_PROVIDERS.find(
        (p) => p.id === "anthropic",
      );
      const deepseekDef = BUILT_IN_FOUNDER_PROVIDERS.find(
        (p) => p.id === "deepseek",
      );
      assert.ok(anthropicDef && deepseekDef);

      const withPriors = await rtAvailableModels(fakeCtx, [
        anthropicDef,
        deepseekDef,
      ]);
      const deepseekEntry = withPriors.find(
        (entry) =>
          entry.providerId === "deepseek" && entry.model === "deepseek-flash",
      );
      assert.equal(deepseekEntry?.externalPrior?.codingRank, 1);
      assert.equal(deepseekEntry?.externalPrior?.codingIndex, 89);

      founderRepo.saveExternalRoutingPriorsEnabled(false);
      const withoutPriors = await rtAvailableModels(fakeCtx, [
        anthropicDef,
        deepseekDef,
      ]);
      const deepseekDisabled = withoutPriors.find(
        (entry) =>
          entry.providerId === "deepseek" && entry.model === "deepseek-flash",
      );
      assert.equal(deepseekDisabled?.externalPrior, undefined);
      assert.equal(
        orderCandidates("coding", withPriors, {}, [], { preset: "balanced" })[0]
          ?.providerId,
        "deepseek",
      );
    } finally {
      dbStore.close();
    }
  } finally {
    harness.cleanup();
  }
});

test("stopping a paid reply mid-stream still records its estimated usage for spend caps", async () => {
  const encoder = new TextEncoder();
  const harness = await createRuntimeHarness({
    respond: (call) => {
      const model = call.body.model ?? "test-model";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      content:
                        "A long answer that the owner stops early. ".repeat(20),
                      role: "assistant",
                    },
                    finish_reason: null,
                  },
                ],
                model,
              })}\n\n`,
            ),
          );
          // The provider never sends its final usage chunk: the reply is
          // stopped before it finishes.
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    },
  });
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    const input = {
      conversationId: harness.runtime.reserveAttachmentConversation(),
      prompt: "Explain the history of the printing press in detail.",
      routeId: "openai",
    };
    const execution = harness.runtime.prepareChatExecution(input);
    const stop = new AbortController();
    for await (const event of harness.runtime.streamChat(
      input,
      async () => [],
      { execution, signal: stop.signal },
    )) {
      if (event.type === "chat.delta") {
        stop.abort();
        break;
      }
    }
    harness.runtime.settleChatExecution(execution, "cancelled", "cancelled");
    const usage = harness.runtime.usageForRun(execution.runId);
    assert.ok(usage, "a stopped run must still have a usage record");
    assert.ok(usage.promptTokens > 0);
    assert.ok(usage.completionTokens > 0);
    assert.notEqual(usage.spendProvenance, "provider_reported");
  } finally {
    harness.cleanup();
  }
});

test("setProviderDisabled pauses a connected provider without deleting its key and resumes it cleanly", async () => {
  const harness = await createRuntimeHarness();
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    await harness.runtime.configureProvider(
      "openrouter",
      "sk-or-v1-test-key-1234567890",
    );

    const pausedState = await harness.runtime.setProviderDisabled(
      "openrouter",
      true,
    );
    assert.ok(pausedState.disabledProviders?.includes("openrouter"));
    const pausedProfile = pausedState.profiles.find(
      (profile) => profile.id === "openrouter",
    );
    assert.equal(pausedProfile?.configured, true);
    assert.equal(pausedProfile?.disabled, true);

    const conversationId = harness.runtime.reserveAttachmentConversation();
    await assert.rejects(
      () =>
        collectChat(harness.runtime, {
          conversationId,
          prompt: "Ping OpenRouter directly while paused",
          routeId: "openrouter",
        }),
      /not configured|unavailable|disabled|paused|no active provider/iu,
    );

    const autoResult = await collectChat(harness.runtime, {
      conversationId,
      prompt: "Say hello using another active provider",
      routeId: "auto",
    });
    assert.ok(autoResult.text.length > 0);
    assert.equal(
      harness.calls.some((call) => call.url.includes("openrouter.ai")),
      false,
      "Auto routing must skip paused providers",
    );

    const resumedState = await harness.runtime.setProviderDisabled(
      "openrouter",
      false,
    );
    assert.equal(
      Boolean(resumedState.disabledProviders?.includes("openrouter")),
      false,
    );
    const resumedProfile = resumedState.profiles.find(
      (profile) => profile.id === "openrouter",
    );
    assert.equal(resumedProfile?.configured, true);
    assert.equal(Boolean(resumedProfile?.disabled), false);

    const resumedResult = await collectChat(harness.runtime, {
      conversationId,
      prompt: "Ping OpenRouter after re-enabling",
      routeId: "openrouter",
    });
    assert.ok(resumedResult.text.length > 0);
    assert.equal(
      harness.calls.some((call) => call.url.includes("openrouter.ai")),
      true,
    );
  } finally {
    harness.cleanup();
  }
});

test("the model named before sending is the one that does the work", async () => {
  const harness = await createRuntimeHarness({
    ollamaModels: [
      {
        digest: "sha256:gemma3",
        modifiedAt: "2026-11-26T00:00:00.000Z",
        name: "gemma3:4b",
        sizeBytes: 4_000_000_000,
      },
    ],
  });
  try {
    for (const provider of ["openai", "deepseek", "google"] as const) {
      await harness.runtime.configureProvider(
        provider,
        `${provider}-fixture-key-01234567890`,
      );
    }
    for (const prompt of [
      "Say hello!",
      "Create a Word report on heat pumps with three sections and a table",
      "Write a TypeScript function that parses dates and explain it",
      // Once named a cloud model while the local one did the work.
      "Summarise the pros and cons of heat pumps",
    ]) {
      const forecast = await harness.runtime.preflightChat({
        prompt,
        routeId: "auto",
      });
      const before = harness.calls.length;
      await collectChat(harness.runtime, {
        conversationId: harness.runtime.reserveAttachmentConversation(),
        prompt,
        routeId: "auto",
      }).catch(() => undefined);
      const first = harness.calls[before];
      assert.ok(first, prompt);
      assert.equal(
        forecast.activeProviderId,
        first.policy.endpointProfile.id,
        `${prompt}: said ${forecast.routeDisplayName}, used ${first.body.model}`,
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("Follow-ups B, C, D end-to-end replay: confidential screenshot web research + memory_search localOnly filter + streamed rich card repair + timings.jsonl", async () => {
  const fetchedUrls: string[] = [];
  let scenarioMode: "laptop" | "weather-omit" | "weather-malformed" = "laptop";
  let turnCall = 0;

  const harness = await createRuntimeHarness({
    duckDuckGoFetch: async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      return new Response(
        '<html><body><a class="result__a" href="https://www.nationaltrust.org.uk/visit/north-east/gibside">Gibside | National Trust</a><div class="result__snippet">Dog-friendly woodland trails and café.</div></body></html>',
        { headers: { "content-type": "text/html" }, status: 200 },
      );
    },
    fetchPublicResearchSource: async (input) => {
      fetchedUrls.push(input.url);
      return {
        bytesRead: 160,
        content:
          "MacBook Air 13-inch M4 24GB RAM 512GB SSD Fair condition £1,000. Fair allows visible scratches and 80% minimum battery health.",
        contentHash: "a".repeat(64),
        contentType: "text/html",
        extractionVersion: "readable-text-v1",
        finalUrl: input.url,
        rawContentHash: "a".repeat(64),
        status: 200,
        truncated: false,
        url: input.url,
      };
    },
    respond: (call) => {
      turnCall += 1;
      const model = call.body.model ?? "gpt-5.2";
      if (scenarioMode === "laptop") {
        if (turnCall === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        function: {
                          arguments: JSON.stringify({
                            query: "laptop computer development projects",
                          }),
                          name: "memory_search",
                        },
                        id: "call_mem_1",
                        index: 0,
                        type: "function",
                      },
                      {
                        function: {
                          arguments: JSON.stringify({
                            url: "https://www.backmarket.co.uk/en-gb/p/macbook-air-13-inch-2025-m4?utm_source=google&fbclid=abc123",
                          }),
                          name: "web__fetch",
                        },
                        id: "call_fetch_1",
                        index: 1,
                        type: "function",
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
              model,
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }], model },
          ]);
        }
        return textReplyResponse(
          model,
          "Good spec for your builds, but £1,000 for Fair condition is steep.",
        );
      }
      if (scenarioMode === "weather-omit") {
        if (turnCall === 1 && (call.body.tools?.length ?? 0) > 0) {
          return toolCallReplyResponse(
            model,
            "call_weather_1",
            "weather__forecast",
            { day: "tomorrow", location: "Hexham" },
          );
        }
        return textReplyResponse(
          model,
          "Go in the morning.\n\nTake a towel for the dog.",
        );
      }
      // weather-malformed: model emits a broken closed teyrin-weather fence
      if (turnCall === 1 && (call.body.tools?.length ?? 0) > 0) {
        return toolCallReplyResponse(
          model,
          "call_weather_2",
          "weather__forecast",
          { day: "tomorrow", location: "Hexham" },
        );
      }
      return textReplyResponse(
        model,
        'Quick check:\n\n```teyrin-weather\n{"broken": true\n```\n\nWrap up warm.',
      );
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("backmarket.co.uk")) {
      fetchedUrls.push(url);
      return new Response(
        "<html><head><title>MacBook Air M4 24GB 512GB Fair - Back Market</title></head><body><main>MacBook Air 13-inch M4 24GB RAM 512GB SSD Fair condition £1,000. Fair allows visible scratches and 80% minimum battery health.</main></body></html>",
        { headers: { "content-type": "text/html" }, status: 200 },
      );
    }
    if (url.includes("geocoding-api.open-meteo.com")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              admin1: "England",
              country: "United Kingdom",
              latitude: 54.97,
              longitude: -2.1,
              name: "Hexham",
              timezone: "Europe/London",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (url.includes("api.open-meteo.com")) {
      const tomorrow = new Date(Date.now() + 86_400_000)
        .toISOString()
        .slice(0, 10);
      const hours = Array.from(
        { length: 24 },
        (_, h) => `${tomorrow}T${String(h).padStart(2, "0")}:00`,
      );
      return new Response(
        JSON.stringify({
          hourly: {
            apparent_temperature: hours.map(() => 5),
            precipitation_probability: hours.map((_, h) => (h >= 13 ? 55 : 20)),
            temperature_2m: hours.map(() => 8),
            time: hours,
            weather_code: hours.map((_, h) => (h >= 13 ? 61 : 3)),
            wind_speed_10m: hours.map(() => 24),
          },
          timezone: "Europe/London",
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  setStepTimingDirectory(harness.directory);
  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-test-openai-key-1234567890",
    );
    for (const fact of [
      "Your dog is called Bramble.",
      "Your daughters are Clara and Ruby.",
      "You are staying near Hexham.",
      "You use a Mac mini remotely for heavy builds.",
      "You develop Northstar and Beacon.",
      "You have £35,000 in easy-access savings in a bank account.",
      "You live in York, UK.",
    ]) {
      harness.runtime.remember({
        category: "fact",
        pinned: true,
        text: fact,
      });
    }
    harness.runtime.remember({
      category: "fact",
      localOnly: true,
      pinned: true,
      text: "My local-only shed alarm code is 9988.",
    });

    // 1. Confidential PNG attachment + Back Market URL + memory_search savings filter
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const conv1 = harness.runtime.reserveAttachmentConversation();
    const uploaded = await harness.runtime.importCompanionAttachment({
      bytes: pngBytes,
      conversationId: conv1,
      displayName: "macbook-screenshot.png",
    });
    assert.ok(uploaded.file.fileId);

    scenarioMode = "laptop";
    turnCall = 0;
    const laptopRes = await collectChat(harness.runtime, {
      attachmentIds: [uploaded.file.fileId],
      conversationId: conv1,
      prompt:
        "Any good? https://www.backmarket.co.uk/en-gb/p/macbook-air-13-inch-2025-m4?utm_source=google&fbclid=abc123",
      routeId: "openai",
    });
    assert.ok(laptopRes.text.includes("Fair condition"));

    // Verify web__search and web__fetch were offered despite confidential PNG!
    const offeredToolNames = (harness.calls[0]?.body.tools ?? []).map(
      (t) => t.function?.name ?? t.name ?? "",
    );
    assert.ok(
      offeredToolNames.includes("web__search") &&
        offeredToolNames.includes("web__fetch"),
      `Expected web__search and web__fetch to remain available with confidential screenshot; got: ${offeredToolNames.join(", ")}`,
    );

    // Verify tracking params were stripped from web.fetch request
    const fetchedBackMarket = fetchedUrls.find((u) =>
      u.includes("backmarket.co.uk"),
    );
    assert.ok(fetchedBackMarket, "Expected web.fetch to hit backmarket.co.uk");
    assert.equal(fetchedBackMarket.includes("utm_source"), false);
    assert.equal(fetchedBackMarket.includes("fbclid"), false);

    // Verify memory_search tool output sent to model returned Mac mini hardware
    // fact and NEVER returned localOnly memories on cloud routes.
    const secondCallToolMessages = JSON.stringify(
      (harness.calls[1]?.body.messages ?? []).filter(
        (m) => (m as { role?: string }).role === "tool",
      ),
    );
    assert.ok(
      secondCallToolMessages.includes("Mac mini"),
      "Expected laptop memory_search to return Mac mini hardware fact",
    );
    assert.equal(
      secondCallToolMessages.includes("9988"),
      false,
      "localOnly memory must never be returned by memory_search on cloud routes",
    );

    // Verify timings.jsonl recorded full turn timing breakdown
    const timingsPath = join(harness.directory, "timings.jsonl");
    assert.equal(
      existsSync(timingsPath),
      true,
      "Expected timings.jsonl to exist",
    );
    const timingLines = readFileSync(timingsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const laptopTiming = timingLines.find((entry) => entry["job"] === "chat");
    assert.ok(laptopTiming, "Expected a chat entry in timings.jsonl");
    const steps = laptopTiming["steps"] as Record<string, unknown> | undefined;
    assert.ok(steps && typeof steps["asked_ai"] === "number");
    assert.ok(typeof steps["first_provider_event"] === "number");
    assert.ok(Array.isArray(laptopTiming["tools"]));
    assert.ok(typeof steps["first_token"] === "number");
    assert.ok(typeof steps["completed"] === "number");

    // 2. Omitted rich card repaired cleanly in live stream AND persisted DB
    scenarioMode = "weather-omit";
    turnCall = 0;
    const conv2 = harness.runtime.reserveAttachmentConversation();
    const omitRes = await collectChat(harness.runtime, {
      conversationId: conv2,
      prompt: "What is the weather like in Hexham tomorrow?",
      routeId: "openai",
    });
    const omitCompleted = omitRes.events.find(
      (ev) => (ev as { type?: string }).type === "chat.completed",
    ) as { content?: string } | undefined;
    assert.ok(omitCompleted?.content?.includes("```teyrin-weather"));
    assert.ok(omitCompleted?.content?.includes("Take a towel for the dog."));
    const persistedOmit = (
      await harness.runtime.getConversation(conv2)
    ).messages.find((m) => m.role === "assistant")?.content;
    assert.ok(persistedOmit?.includes("```teyrin-weather"));
    assert.ok(persistedOmit?.includes("Take a towel for the dog."));

    // The same card shows in an Incognito chat.
    turnCall = 0;
    const incognitoRes = await collectChat(harness.runtime, {
      conversationId: harness.runtime.reserveAttachmentConversation(),
      privacyMode: "incognito",
      prompt: "What is the weather like in Hexham tomorrow?",
      routeId: "openai",
    });
    const incognitoCompleted = incognitoRes.events.find(
      (ev) => (ev as { type?: string }).type === "chat.completed",
    ) as { content?: string } | undefined;
    assert.ok(incognitoCompleted?.content?.includes("```teyrin-weather"));

    // 3. Malformed closed weather card replaced cleanly in live stream AND persisted DB
    scenarioMode = "weather-malformed";
    turnCall = 0;
    const conv3 = harness.runtime.reserveAttachmentConversation();
    const malformedRes = await collectChat(harness.runtime, {
      conversationId: conv3,
      prompt: "Weather check for Hexham tomorrow",
      routeId: "openai",
    });
    const malformedCompleted = malformedRes.events.find(
      (ev) => (ev as { type?: string }).type === "chat.completed",
    ) as { content?: string } | undefined;
    assert.ok(malformedCompleted?.content?.includes("```teyrin-weather"));
    assert.equal(malformedCompleted?.content?.includes('"broken"'), false);
    assert.ok(malformedCompleted?.content?.includes("Wrap up warm."));
    const persistedMalformed = (
      await harness.runtime.getConversation(conv3)
    ).messages.find((m) => m.role === "assistant")?.content;
    assert.ok(persistedMalformed?.includes("```teyrin-weather"));
    assert.equal(persistedMalformed?.includes('"broken"'), false);
    assert.ok(persistedMalformed?.includes("Wrap up warm."));
  } finally {
    setStepTimingDirectory(undefined);
    globalThis.fetch = originalFetch;
    harness.cleanup();
  }
});
