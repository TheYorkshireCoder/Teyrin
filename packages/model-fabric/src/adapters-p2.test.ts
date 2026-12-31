import assert from "node:assert/strict";
import test from "node:test";

import {
  MODEL_CONTRACT_VERSION,
  MODEL_EXECUTION_V2_CONTRACT_VERSION,
  assertModelToolCallContentBlock,
  type ModelEvent,
  type ModelExecutionPolicyV2,
  type ModelRequest,
  type ModelToolDefinition,
} from "@teyrin/contracts";

import {
  REVIEWED_MODEL_CATALOGUE_V1,
  createBoundedProviderAdapter,
  createDirectAnthropicAdapter,
  createDirectDeepSeekAdapter,
  createDirectGeminiAdapter,
  createDirectOpenAiAdapter,
  createGenericOpenAiCompatibleAdapter,
  createOpenRouterAdapter,
  estimateRunCost,
  normaliseProviderError,
  usageCostUsd,
} from "./index.js";
import { createWireToolNameCodec, parseDataUrl } from "./adapter-shared.js";
import { stripGeminiUnsupportedSchemaFields } from "./gemini.js";
import {
  DEFAULT_CLOUD_STREAM_IDLE_TIMEOUT_MS,
  normaliseOpenAiUsage,
} from "./openai-compatible.js";
import {
  ProviderHttpError,
  classifyProviderBadRequest,
  createProviderHttpError,
} from "./redaction.js";

const FIXTURE_KEY = ["fixture", "p2", "key"].join("-");
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const searchTool: ModelToolDefinition = {
  description: "Search project docs by query and URL.",
  inputSchema: {
    additionalProperties: false,
    properties: {
      query: { minLength: 1, type: "string" },
      url: { type: "string" },
    },
    required: ["query"],
    type: "object",
  },
  name: "fixture.search",
};

const pingTool: ModelToolDefinition = {
  description: "Zero-argument ping tool.",
  inputSchema: {
    additionalProperties: false,
    properties: {},
    type: "object",
  },
  name: "fixture.ping",
};

function makePolicy(
  endpoint: string,
  id: string,
  permittedModels: readonly string[],
): ModelExecutionPolicyV2 {
  return {
    contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
    dataPolicy: {
      allowedClassifications: ["internal", "public"],
      allowedResidencies: ["global"],
      localOnly: false,
      zeroRetentionRequired: false,
    },
    endpointProfile: {
      dataHandling: {
        acceptedClassifications: ["internal", "public"],
        local: false,
        residencies: ["global"],
        zeroRetention: false,
      },
      endpoint,
      id,
      kind: "approved_provider",
      permittedModels,
      trustPolicy: "approved",
    },
    limits: {
      maxBytes: 1_000_000,
      maxChunks: 1_000,
      maxCompletionTokens: 4_096,
      maxEventBytes: 100_000,
      maxLineBytes: 100_000,
      maxPromptTokens: 64_000,
      timeoutMs: 10_000,
    },
  };
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

function sseFromEvents(
  frames: readonly { readonly data: unknown; readonly event?: string }[],
): Response {
  const text = frames
    .map((frame) => {
      const data =
        typeof frame.data === "string"
          ? frame.data
          : JSON.stringify(frame.data);
      return `${frame.event ? `event: ${frame.event}\n` : ""}data: ${data}\n\n`;
    })
    .join("");
  return new Response(text, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("direct Anthropic adapter streams thinking, signatures, tool calls, prompt caching, and multimodal tool results", async () => {
  const captured: {
    body: Record<string, unknown>;
    headers: Record<string, string>;
    redirect: string | undefined;
    url: string;
  }[] = [];

  const policy = makePolicy(
    "https://api.anthropic.com/v1/messages",
    "anthropic",
    ["claude-sonnet-5"],
  );
  const adapter = createDirectAnthropicAdapter({
    fetchImplementation: async (input, init) => {
      captured.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        headers: init?.headers as Record<string, string>,
        redirect: init?.redirect,
        url: String(input),
      });
      return sseFromEvents([
        {
          data: {
            message: {
              id: "msg_01",
              usage: {
                cache_creation_input_tokens: 120,
                cache_read_input_tokens: 800,
                input_tokens: 80,
                output_tokens: 1,
              },
            },
            type: "message_start",
          },
          event: "message_start",
        },
        {
          data: {
            content_block: { thinking: "", type: "thinking" },
            index: 0,
            type: "content_block_start",
          },
          event: "content_block_start",
        },
        {
          data: {
            delta: {
              thinking: "Checking screenshot first.",
              type: "thinking_delta",
            },
            index: 0,
            type: "content_block_delta",
          },
          event: "content_block_delta",
        },
        {
          data: {
            delta: { signature: "sig_anthropic_xyz", type: "signature_delta" },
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
            content_block: { text: "", type: "text" },
            index: 1,
            type: "content_block_start",
          },
          event: "content_block_start",
        },
        {
          data: {
            delta: { text: "Looking it up now.", type: "text_delta" },
            index: 1,
            type: "content_block_delta",
          },
          event: "content_block_delta",
        },
        {
          data: { index: 1, type: "content_block_stop" },
          event: "content_block_stop",
        },
        {
          data: {
            content_block: {
              id: "toolu_provider_01",
              input: {},
              name: "fixture__search",
              type: "tool_use",
            },
            index: 2,
            type: "content_block_start",
          },
          event: "content_block_start",
        },
        {
          data: {
            delta: {
              partial_json: '{"query":"status","url":"https://example.test"}',
              type: "input_json_delta",
            },
            index: 2,
            type: "content_block_delta",
          },
          event: "content_block_delta",
        },
        {
          data: { index: 2, type: "content_block_stop" },
          event: "content_block_stop",
        },
        {
          data: {
            delta: { stop_reason: "tool_use" },
            type: "message_delta",
            usage: { output_tokens: 45 },
          },
          event: "message_delta",
        },
        { data: { type: "message_stop" }, event: "message_stop" },
      ]);
    },
    policy,
  });

  const roundTripRequest: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "anthropic-req-1",
    messages: [
      {
        content: [{ text: "You are a careful assistant.", type: "text" }],
        id: "sys-1",
        role: "system",
        sourceTrust: "system",
      },
      {
        content: [{ text: "Inspect the first page.", type: "text" }],
        id: "usr-1",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [
          {
            signature: "prev_sig_001",
            thinking: "Prior reasoning to preserve verbatim.",
            type: "thinking",
          },
          {
            argumentsJson: '{"query":"page1"}',
            id: "call-prev-0",
            name: "fixture.search",
            type: "tool_call",
          },
        ],
        id: "asst-1",
        role: "assistant",
        sourceTrust: "external",
      },
      {
        content: [
          {
            content: "Screenshot attached.",
            images: [
              { mediaType: "image/png", type: "image", url: TINY_PNG_DATA_URL },
            ],
            name: "fixture.search",
            status: "success",
            toolCallId: "call-prev-0",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "tool-1",
        role: "tool",
        sourceTrust: "external",
      },
      {
        content: [{ text: "Now check status.", type: "text" }],
        id: "usr-2",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "claude-sonnet-5",
    parallelToolCalls: true,
    promptCache: { enabled: true, key: "anthropic-session-1" },
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-anthropic-1",
    toolChoice: "auto",
    tools: [searchTool, pingTool],
  };

  const events = await collect(
    adapter.stream(roundTripRequest, { apiKey: FIXTURE_KEY }),
  );

  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.redirect, "error");
  assert.equal(req.headers["anthropic-version"], "2023-06-01");
  assert.equal(req.headers["x-api-key"], FIXTURE_KEY);
  assert.equal(JSON.stringify(req.body).includes(FIXTURE_KEY), false);

  // Verify prompt caching breakpoints on system, last tool, and stable prefix boundary.
  const system = req.body.system as readonly Record<string, unknown>[];
  assert.deepEqual(system[0]?.cache_control, { type: "ephemeral" });
  const tools = req.body.tools as readonly Record<string, unknown>[];
  assert.equal(tools[0]?.cache_control, undefined);
  assert.deepEqual(tools[1]?.cache_control, { type: "ephemeral" });

  // Verify thinking + signature round-trip and multimodal tool_result with base64 image.
  const messages = req.body.messages as readonly {
    content: readonly Record<string, unknown>[];
    role: string;
  }[];
  assert.equal(messages[1]?.role, "assistant");
  assert.deepEqual(messages[1]?.content[0], {
    signature: "prev_sig_001",
    thinking: "Prior reasoning to preserve verbatim.",
    type: "thinking",
  });
  const toolResultBlock = messages[2]?.content[0] as {
    content: readonly Record<string, unknown>[];
    tool_use_id: string;
    type: string;
  };
  assert.equal(toolResultBlock.type, "tool_result");
  assert.equal(toolResultBlock.tool_use_id, "call-prev-0");
  assert.equal(toolResultBlock.content[1]?.type, "image");
  assert.equal(
    (toolResultBlock.content[1]?.source as Record<string, unknown>).type,
    "base64",
  );
  // Consecutive tool + user messages merged cleanly with stable prefix breakpoint on assistant turn.
  assert.deepEqual(messages[1]?.content.at(-1)?.cache_control, {
    type: "ephemeral",
  });

  // Verify emitted canonical events & usage.
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "response.started",
      "thinking_delta",
      "thinking_delta",
      "response.delta",
      "response.tool_call.started",
      "response.tool_call.arguments.delta",
      "response.tool_call.completed",
      "response.completed",
    ],
  );
  assert.equal(JSON.stringify(events).includes("toolu_provider_01"), false);
  const completed = events.at(-1)!;
  assert.equal(completed.type, "response.completed");
  if (completed.type === "response.completed") {
    assert.equal(completed.finishReason, "tool_call");
    assert.deepEqual(completed.content[0], {
      signature: "sig_anthropic_xyz",
      thinking: "Checking screenshot first.",
      type: "thinking",
    });
    assert.deepEqual(completed.content[1], {
      text: "Looking it up now.",
      type: "text",
    });
    assert.equal(completed.content[2]?.type, "tool_call");
    assert.deepEqual(completed.usage, {
      cacheCreationTokens: 120,
      cacheReadTokens: 800,
      completionTokens: 45,
      promptTokens: 1_000,
      totalTokens: 1_045,
    });
  }

  // Verify createBoundedProviderAdapter auto-dispatches Anthropic endpoint.
  const autoAdapter = createBoundedProviderAdapter({
    fetchImplementation: async () =>
      sseFromEvents([
        {
          data: {
            message: { usage: { input_tokens: 10, output_tokens: 2 } },
            type: "message_start",
          },
        },
        {
          data: {
            content_block: { text: "OK", type: "text" },
            index: 0,
            type: "content_block_start",
          },
        },
        { data: { index: 0, type: "content_block_stop" } },
        {
          data: {
            delta: { stop_reason: "end_turn" },
            type: "message_delta",
            usage: { output_tokens: 2 },
          },
        },
        { data: { type: "message_stop" } },
      ]),
    policy,
  });
  const autoEvents = await collect(
    autoAdapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "anthropic-auto-1",
        messages: [
          {
            content: [{ text: "Hi", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
        ],
        model: "claude-sonnet-5",
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
        },
        role: "reasoner",
        taskId: "task-auto-1",
      },
      { apiKey: FIXTURE_KEY },
    ),
  );
  assert.equal(autoEvents.at(-1)?.type, "response.completed");

  // Reject wrong endpoint.
  assert.throws(
    () =>
      createDirectAnthropicAdapter({
        policy: makePolicy(
          "https://evil.example.test/v1/messages",
          "anthropic",
          ["claude-sonnet-5"],
        ),
      }),
    /fixed HTTPS endpoint/,
  );
});

test("direct Gemini adapter authenticates via x-goog-api-key header, preserves thoughtSignature, and supports multimodal functionResponse", async () => {
  const captured: {
    body: Record<string, unknown>;
    headers: Record<string, string>;
    redirect: string | undefined;
    url: string;
  }[] = [];

  const policy = makePolicy(
    "https://generativelanguage.googleapis.com/v1beta/models",
    "google",
    ["gemini-3.7-flash"],
  );
  const adapter = createDirectGeminiAdapter({
    fetchImplementation: async (input, init) => {
      captured.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        headers: init?.headers as Record<string, string>,
        redirect: init?.redirect,
        url: String(input),
      });
      return sseFromEvents([
        {
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: "Evaluating tool options.",
                      thought: true,
                      thoughtSignature: "gem_sig_round2",
                    },
                  ],
                  role: "model",
                },
              },
            ],
          },
        },
        {
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        args: {
                          query: "gemini-docs",
                          url: "https://ai.google.dev",
                        },
                        name: "fixture__search",
                      },
                      thoughtSignature: "gem_sig_round2_final",
                    },
                  ],
                  role: "model",
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              cachedContentTokenCount: 600,
              candidatesTokenCount: 24,
              promptTokenCount: 1_000,
              thoughtsTokenCount: 16,
              totalTokenCount: 1_040,
            },
          },
        },
      ]);
    },
    policy,
  });

  const geminiRequest: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "gemini-req-1",
    messages: [
      {
        content: [{ text: "Be concise.", type: "text" }],
        id: "sys-1",
        role: "system",
        sourceTrust: "system",
      },
      {
        content: [{ text: "Check the screenshot.", type: "text" }],
        id: "usr-1",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [
          {
            signature: "gem_sig_round1",
            thinking: "Initial thought.",
            type: "thinking",
          },
          {
            argumentsJson: '{"query":"initial"}',
            id: "call-gem-0",
            name: "fixture.search",
            type: "tool_call",
          },
        ],
        id: "asst-1",
        role: "assistant",
        sourceTrust: "external",
      },
      {
        content: [
          {
            content: "Found visual diff.",
            images: [
              { mediaType: "image/png", type: "image", url: TINY_PNG_DATA_URL },
            ],
            name: "fixture.search",
            status: "success",
            toolCallId: "call-gem-0",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "tool-1",
        role: "tool",
        sourceTrust: "external",
      },
    ],
    model: "gemini-3.7-flash",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-gemini-1",
    toolChoice: "auto",
    tools: [searchTool],
  };

  const events = await collect(
    adapter.stream(geminiRequest, { apiKey: FIXTURE_KEY }),
  );

  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(
    req.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.7-flash:streamGenerateContent?alt=sse",
  );
  assert.equal(req.url.includes(FIXTURE_KEY), false);
  assert.equal(req.url.includes("key="), false);
  assert.equal(req.headers["x-goog-api-key"], FIXTURE_KEY);
  assert.equal(req.redirect, "error");

  // Verify thoughtSignature preservation, multimodal functionResponse inlineData, and stripped additionalProperties.
  const contents = req.body.contents as readonly {
    parts: readonly Record<string, unknown>[];
    role: string;
  }[];
  assert.equal(contents[1]?.role, "model");
  assert.deepEqual(contents[1]?.parts[0], {
    text: "Initial thought.",
    thought: true,
    thoughtSignature: "gem_sig_round1",
  });
  const fnResponse = (
    contents[2]?.parts[0] as { functionResponse: Record<string, unknown> }
  ).functionResponse;
  assert.equal(fnResponse.name, "fixture__search");
  const inlineParts = fnResponse.parts as readonly {
    inlineData: { data: string; mimeType: string };
  }[];
  assert.equal(inlineParts[0]?.inlineData.mimeType, "image/png");
  assert.ok(inlineParts[0]?.inlineData.data.length > 10);

  const fnDecl = (
    req.body.tools as readonly {
      functionDeclarations: readonly Record<string, unknown>[];
    }[]
  )[0]?.functionDeclarations[0] as { parameters: Record<string, unknown> };
  assert.equal(fnDecl.parameters.additionalProperties, undefined);

  // Verify streamed events & usage.
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "response.started",
      "thinking_delta",
      "response.tool_call.started",
      "response.tool_call.arguments.delta",
      "response.tool_call.completed",
      "response.completed",
    ],
  );
  const completed = events.at(-1)!;
  assert.equal(completed.type, "response.completed");
  if (completed.type === "response.completed") {
    assert.equal(completed.finishReason, "tool_call");
    assert.deepEqual(completed.content[0], {
      signature: "gem_sig_round2_final",
      thinking: "Evaluating tool options.",
      type: "thinking",
    });
    assert.deepEqual(completed.usage, {
      cacheReadTokens: 600,
      completionTokens: 40,
      promptTokens: 1_000,
      totalTokens: 1_040,
    });
  }

  // Verify redaction strips Gemini-style API keys too.
  const redacted = normaliseProviderError(
    new Error("x-goog-api-key: AIzaSyFixtureSecret123456 failed"),
  );
  assert.equal(redacted.message.includes("AIzaSyFixtureSecret123456"), false);
});

test("OpenAI-compatible adapter sends max_completion_tokens for GPT-5/o-series, prompt caching, multimodal tool results, and thinking round-trip", async () => {
  const sentBodies: Record<string, unknown>[] = [];

  const openAiPolicy = makePolicy(
    "https://api.openai.com/v1/chat/completions",
    "openai",
    ["gpt-5.2", "o3-mini", "gpt-4o"],
  );
  const openAiAdapter = createBoundedProviderAdapter({
    fetchImplementation: async (_input, init) => {
      sentBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return sseFromEvents([
        {
          data: {
            choices: [
              {
                delta: {
                  content: "Done.",
                  reasoning_details: [
                    {
                      signature: "or_sig_1",
                      text: "Checking cache.",
                      type: "reasoning.text",
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              completion_tokens: 10,
              prompt_tokens: 500,
              prompt_tokens_details: { cached_tokens: 400 },
              total_tokens: 510,
            },
          },
        },
        { data: "[DONE]" },
      ]);
    },
    policy: openAiPolicy,
  });

  const baseReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "openai-p2-1",
    messages: [
      {
        content: [{ text: "System prompt.", type: "text" }],
        id: "m1",
        role: "system",
        sourceTrust: "system",
      },
      {
        content: [{ text: "First question.", type: "text" }],
        id: "m2",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [
          { thinking: "Thought from round 1.", type: "thinking" },
          {
            argumentsJson: '{"query":"img"}',
            id: "call-1",
            name: "fixture.search",
            type: "tool_call",
          },
        ],
        id: "m3",
        role: "assistant",
        sourceTrust: "external",
      },
      {
        content: [
          {
            content: "Image result.",
            images: [
              { mediaType: "image/png", type: "image", url: TINY_PNG_DATA_URL },
            ],
            name: "fixture.search",
            status: "success",
            toolCallId: "call-1",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "m4",
        role: "tool",
        sourceTrust: "external",
      },
      {
        content: [{ text: "Summarize.", type: "text" }],
        id: "m5",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "gpt-5.2",
    parallelToolCalls: true,
    promptCache: { enabled: true, key: "stable-key-42" },
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-openai-p2",
    toolChoice: "auto",
    tools: [searchTool],
  };

  const events = await collect(
    openAiAdapter.stream(baseReq, { apiKey: FIXTURE_KEY }),
  );
  assert.equal(sentBodies[0]?.max_completion_tokens, 4_096);
  assert.equal(sentBodies[0]?.max_tokens, undefined);
  assert.equal(sentBodies[0]?.prompt_cache_key, "stable-key-42");

  const sentMessages = sentBodies[0]?.messages as readonly Record<
    string,
    unknown
  >[];
  assert.equal(sentMessages[2]?.reasoning_content, "Thought from round 1.");
  // Multimodal tool results emit text inside role:"tool" and push image_url in a follow-up role:"user" message.
  assert.equal(sentMessages[3]?.role, "tool");
  assert.equal(sentMessages[3]?.content, "Image result.");
  assert.equal(sentMessages[4]?.role, "user");
  const followUpImageContent = sentMessages[4]?.content as readonly Record<
    string,
    unknown
  >[];
  assert.equal(Array.isArray(followUpImageContent), true);
  assert.equal(followUpImageContent[0]?.type, "text");
  assert.match(
    String(followUpImageContent[0]?.text),
    /Image returned by tool fixture\.search:/,
  );
  assert.equal(followUpImageContent[1]?.type, "image_url");

  const completed = events.at(-1)!;
  assert.equal(completed.type, "response.completed");
  if (completed.type === "response.completed") {
    assert.deepEqual(completed.usage, {
      cacheReadTokens: 400,
      completionTokens: 10,
      promptTokens: 500,
      totalTokens: 510,
    });
    assert.deepEqual(completed.content[0], {
      signature: "or_sig_1",
      thinking: "Checking cache.",
      type: "thinking",
    });
  }

  // o3-mini uses max_completion_tokens; gpt-4o keeps max_tokens.
  await collect(
    openAiAdapter.stream(
      { ...baseReq, model: "o3-mini" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  assert.equal(sentBodies[1]?.max_completion_tokens, 4_096);
  assert.equal(sentBodies[1]?.max_tokens, undefined);

  await collect(
    openAiAdapter.stream(
      { ...baseReq, model: "gpt-4o" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  assert.equal(sentBodies[2]?.max_tokens, 4_096);
  assert.equal(sentBodies[2]?.max_completion_tokens, undefined);

  // OpenRouter with promptCache enabled adds cache_control breakpoints + prompt_cache_key.
  let openRouterBody: Record<string, unknown> | undefined;
  const openRouterAdapter = createOpenRouterAdapter(async (_input, init) => {
    openRouterBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseFromEvents([
      {
        data: {
          choices: [{ delta: { content: "Cached." }, finish_reason: "stop" }],
          usage: {
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 250,
            completion_tokens: 4,
            prompt_tokens: 400,
            total_tokens: 404,
          },
        },
      },
      { data: "[DONE]" },
    ]);
  });
  const orEvents = await collect(
    openRouterAdapter.stream(
      { ...baseReq, model: "anthropic/claude-sonnet-5" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  assert.equal(openRouterBody?.prompt_cache_key, "stable-key-42");
  const orMsgs = openRouterBody?.messages as readonly Record<string, unknown>[];
  assert.deepEqual(
    (orMsgs[0]?.content as readonly Record<string, unknown>[])[0]
      ?.cache_control,
    { type: "ephemeral" },
  );
  assert.deepEqual(
    (openRouterBody?.tools as readonly Record<string, unknown>[])[0]
      ?.cache_control,
    { type: "ephemeral" },
  );
  const orCompleted = orEvents.at(-1)!;
  if (orCompleted.type === "response.completed") {
    assert.equal(orCompleted.usage.cacheReadTokens, 250);
    assert.equal(orCompleted.usage.cacheCreationTokens, 100);
  }
});

test("OpenAiToolCallAccumulator tolerates out-of-order indices, split names, omitted type, benign unknown fields, and recoverable malformed JSON", async () => {
  const toolReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "resilient-req-1",
    messages: [
      {
        content: [{ text: "Call two tools.", type: "text" }],
        id: "m1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "demo-model",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-resilient",
    toolChoice: "auto",
    tools: [searchTool, pingTool],
  };

  const adapter = createGenericOpenAiCompatibleAdapter(
    {
      endpoint: "https://models.example.test/v1/chat/completions",
      id: "resilient",
    },
    async () =>
      sseFromEvents([
        // Out-of-order index 2 first, split function.name, omitted type, benign extra fields.
        {
          data: {
            choices: [
              {
                delta: {
                  obfuscation: "benign-extra",
                  tool_calls: [
                    {
                      extra_content: { google: { thought_signature: "ok" } },
                      function: { name: "fixture." },
                      id: "call_second",
                      index: 2,
                    },
                  ],
                },
              },
            ],
          },
        },
        {
          data: {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      function: {
                        arguments: '{"query":"broken',
                        name: "search",
                      },
                      index: 2,
                    },
                  ],
                },
              },
            ],
          },
        },
        // Index 0 arrives AFTER index 2, with empty arguments string for 0-arg ping tool.
        {
          data: {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      function: { arguments: "", name: "fixture.ping" },
                      id: "call_first",
                      index: 0,
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              completion_tokens: 12,
              prompt_tokens: 20,
              total_tokens: 32,
            },
          },
        },
        { data: "[DONE]" },
      ]),
  );

  const events: ModelEvent[] = await collect(
    adapter.stream(toolReq, { apiKey: FIXTURE_KEY }),
  );
  const completed = events.at(-1)!;
  assert.equal(completed.type, "response.completed");
  if (completed.type === "response.completed") {
    const calls = completed.content.filter((b) => b.type === "tool_call");
    assert.equal(calls.length, 2);
    // Sorted by index: index 0 (ping -> "{}") then index 2 (search -> safe malformed wrapper).
    assert.equal(calls[0]?.name, "fixture.ping");
    assert.equal(calls[0]?.argumentsJson, "{}");
    assert.doesNotThrow(() =>
      assertModelToolCallContentBlock(calls[0]!, pingTool),
    );

    assert.equal(calls[1]?.name, "fixture.search");
    // Valid canonical tool_call block (did not fatally crash stream), yet fails tool schema
    // so chat-loop returns recoverable tool_arguments_invalid to the model.
    assert.doesNotThrow(() => assertModelToolCallContentBlock(calls[1]!));
    assert.throws(() => assertModelToolCallContentBlock(calls[1]!, searchTool));
    const parsed = JSON.parse(calls[1]!.argumentsJson) as Record<
      string,
      unknown
    >;
    assert.equal(parsed.malformedArgumentsJson, '{"query":"broken');
  }

  // Reserved authority keys MUST still fail closed!
  const forgedAdapter = createDirectOpenAiAdapter(async () =>
    sseFromEvents([
      {
        data: {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    function: {
                      arguments: '{"query":"ok","approvalToken":"forged"}',
                      name: "fixture.search",
                    },
                    id: "call_forged",
                    index: 0,
                    type: "function",
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      },
      { data: "[DONE]" },
    ]),
  );
  await assert.rejects(
    collect(forgedAdapter.stream(toolReq, { apiKey: FIXTURE_KEY })),
    /argument key/,
  );
});

test("usageCostUsd and estimateRunCost discount cacheReadTokens accurately", () => {
  // Default 90% discount (0.1x prompt rate) when no explicit cache rate is provided.
  const price = {
    completionPerMillionTokens: 20,
    promptPerMillionTokens: 10,
  };
  const cost = usageCostUsd(
    {
      cacheReadTokens: 800_000,
      completionTokens: 100_000,
      promptTokens: 1_000_000,
    },
    price,
  );
  // Uncached: 200k @ $10/M = $2.00; Cache read: 800k @ $1/M = $0.80; Completion: 100k @ $20/M = $2.00 -> $4.80
  assert.equal(Number(cost.toFixed(6)), 4.8);

  // Explicit cache creation + read rates (e.g. Anthropic 1.25x write, 0.1x read).
  const claude = REVIEWED_MODEL_CATALOGUE_V1.find(
    (item) => item.provider === "anthropic" && item.model === "claude-sonnet-5",
  )!;
  assert.equal(claude.promptCaching?.supported, true);
  const runCost = estimateRunCost(claude, {
    cacheCreationTokens: 200_000,
    cacheReadTokens: 600_000,
    completionTokens: 100_000,
    promptTokens: 1_000_000,
  });
  // Uncached: 200k @ $2/M = $0.40; Creation: 200k @ $2.50/M = $0.50; Read: 600k @ $0.20/M = $0.12; Out: 100k @ $10/M = $1.00 -> $2.02
  assert.equal(Number(runCost.amount!.toFixed(6)), 2.02);
  assert.equal(runCost.display, "$2.02");
});

test("wire tool-name codec encodes dotted and long tool names safely, avoids collisions, and decodes across OpenAI-compatible, Anthropic, and Gemini adapters", async () => {
  const webSearchTool: ModelToolDefinition = {
    description: "Search the public web.",
    inputSchema: {
      additionalProperties: false,
      properties: { query: { minLength: 1, type: "string" } },
      required: ["query"],
      type: "object",
    },
    name: "web.search",
  };
  const mcpTool: ModelToolDefinition = {
    description: "List GitHub pull requests via MCP.",
    inputSchema: {
      additionalProperties: false,
      properties: { repo: { minLength: 1, type: "string" } },
      required: ["repo"],
      type: "object",
    },
    name: "mcp.github.list_prs",
  };
  const veryLongTool: ModelToolDefinition = {
    description: "Long MCP tool name exceeding 64 characters.",
    inputSchema: {
      additionalProperties: false,
      properties: {},
      type: "object",
    },
    name: "mcp.organization_alpha.service_beta.subsystem_gamma.list_pull_requests_v2",
  };
  const collidingPlainTool: ModelToolDefinition = {
    description:
      "Already wire-safe tool whose name matches encoded web.search.",
    inputSchema: {
      additionalProperties: false,
      properties: {},
      type: "object",
    },
    name: "web__search",
  };

  const wirePattern = /^[a-zA-Z0-9_-]{1,64}$/;
  const codec = createWireToolNameCodec([
    webSearchTool,
    mcpTool,
    veryLongTool,
    collidingPlainTool,
  ]);
  const encodedNames = [
    codec.encode(webSearchTool.name),
    codec.encode(mcpTool.name),
    codec.encode(veryLongTool.name),
    codec.encode(collidingPlainTool.name),
  ];
  assert.equal(new Set(encodedNames).size, 4, "wire names must never collide");
  for (const wireName of encodedNames) {
    assert.match(wireName, wirePattern);
  }
  assert.equal(codec.encode("web__search"), "web__search");
  assert.notEqual(codec.encode("web.search"), "web__search");
  assert.equal(codec.decode(codec.encode("web.search")), "web.search");
  assert.equal(
    codec.decode(codec.encode(veryLongTool.name)),
    veryLongTool.name,
  );
  assert.equal(codec.decode("undeclared__tool"), undefined);

  // Historical-only tools encode cleanly outbound but MUST NOT decode inbound.
  const historyCodec = createWireToolNameCodec(
    [webSearchTool],
    [
      {
        content: [
          {
            argumentsJson: '{"repo":"teyrin"}',
            id: "call-hist-1",
            name: "mcp.github.list_prs",
            type: "tool_call",
          },
        ],
        id: "hist-asst-1",
        role: "assistant",
        sourceTrust: "external",
      },
    ],
  );
  assert.equal(
    historyCodec.encode("mcp.github.list_prs"),
    "mcp__github__list_prs",
  );
  assert.equal(historyCodec.decode("mcp__github__list_prs"), undefined);

  const baseToolReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "wire-codec-req-1",
    messages: [
      {
        content: [{ text: "Check weather and PRs.", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [
          {
            argumentsJson: '{"query":"weather Leeds"}',
            id: "call-prev-web",
            name: "web.search",
            type: "tool_call",
          },
        ],
        id: "a1",
        role: "assistant",
        sourceTrust: "external",
      },
      {
        content: [
          {
            content: "Leeds: 12C",
            name: "web.search",
            status: "success",
            toolCallId: "call-prev-web",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "t1",
        role: "tool",
        sourceTrust: "external",
      },
    ],
    model: "deepseek-chat",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-wire-codec",
    toolChoice: { name: "mcp.github.list_prs", type: "tool" },
    tools: [webSearchTool, mcpTool],
  };

  // 1. OpenAI-compatible (DeepSeek) round-trip
  let openAiBody: Record<string, unknown> | undefined;
  const deepSeekAdapter = createDirectDeepSeekAdapter({
    fetchImplementation: async (_input, init) => {
      openAiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseFromEvents([
        {
          data: {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      function: {
                        arguments: '{"repo":"teyrin/core"}',
                        name: "mcp__github__list_prs",
                      },
                      id: "call_ds_1",
                      index: 0,
                      type: "function",
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              completion_tokens: 10,
              prompt_tokens: 20,
              total_tokens: 30,
            },
          },
        },
        { data: "[DONE]" },
      ]);
    },
    policy: {
      ...makePolicy("https://api.deepseek.com/chat/completions", "deepseek", [
        "deepseek-chat",
      ]),
      limits: {
        ...makePolicy("https://api.deepseek.com/chat/completions", "deepseek", [
          "deepseek-chat",
        ]).limits,
        maxCompletionTokens: 32_000,
      },
    },
  });
  const dsEvents = await collect(
    deepSeekAdapter.stream(baseToolReq, { apiKey: FIXTURE_KEY }),
  );
  // DeepSeek deepseek-chat max_tokens cap (32_000 -> 8_192)
  assert.equal(openAiBody?.max_tokens, 8_192);
  const dsTools = openAiBody?.tools as readonly {
    function: { name: string };
  }[];
  assert.deepEqual(
    dsTools.map((t) => t.function.name),
    ["web__search", "mcp__github__list_prs"],
  );
  assert.deepEqual(openAiBody?.tool_choice, {
    function: { name: "mcp__github__list_prs" },
    type: "function",
  });
  const dsMessages = openAiBody?.messages as readonly Record<string, unknown>[];
  assert.equal(
    (dsMessages[1]?.tool_calls as readonly { function: { name: string } }[])[0]
      ?.function.name,
    "web__search",
  );
  assert.equal(dsMessages[2]?.name, "web__search");
  const dsStarted = dsEvents.find(
    (e) => e.type === "response.tool_call.started",
  );
  assert.equal(
    dsStarted?.type === "response.tool_call.started" ? dsStarted.name : "",
    "mcp.github.list_prs",
  );
  const dsCompleted = dsEvents.at(-1);
  assert.equal(dsCompleted?.type, "response.completed");
  if (dsCompleted?.type === "response.completed") {
    const call = dsCompleted.content.find((b) => b.type === "tool_call");
    assert.equal(
      call?.type === "tool_call" ? call.name : "",
      "mcp.github.list_prs",
    );
  }

  // 2. Anthropic round-trip
  let anthropicBody: Record<string, unknown> | undefined;
  const anthropicAdapter = createDirectAnthropicAdapter({
    fetchImplementation: async (_input, init) => {
      anthropicBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseFromEvents([
        {
          data: {
            message: { usage: { input_tokens: 20, output_tokens: 1 } },
            type: "message_start",
          },
          event: "message_start",
        },
        {
          data: {
            content_block: {
              id: "toolu_wire_1",
              input: { repo: "teyrin/core" },
              name: "mcp__github__list_prs",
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
            usage: { output_tokens: 12 },
          },
          event: "message_delta",
        },
        { data: { type: "message_stop" }, event: "message_stop" },
      ]);
    },
    policy: makePolicy("https://api.anthropic.com/v1/messages", "anthropic", [
      "claude-sonnet-4-5",
    ]),
  });
  const antEvents = await collect(
    anthropicAdapter.stream(
      { ...baseToolReq, model: "claude-sonnet-4-5" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const antTools = anthropicBody?.tools as readonly { name: string }[];
  assert.deepEqual(
    antTools.map((t) => t.name),
    ["web__search", "mcp__github__list_prs"],
  );
  assert.equal(
    (anthropicBody?.tool_choice as { name: string }).name,
    "mcp__github__list_prs",
  );
  const antMessages = anthropicBody?.messages as readonly {
    content: readonly Record<string, unknown>[];
  }[];
  assert.equal(antMessages[1]?.content[0]?.name, "web__search");
  const antCompleted = antEvents.at(-1);
  assert.equal(antCompleted?.type, "response.completed");
  if (antCompleted?.type === "response.completed") {
    const call = antCompleted.content.find((b) => b.type === "tool_call");
    assert.equal(
      call?.type === "tool_call" ? call.name : "",
      "mcp.github.list_prs",
    );
  }

  // 3. Gemini round-trip
  let geminiBody: Record<string, unknown> | undefined;
  const geminiAdapter = createDirectGeminiAdapter({
    fetchImplementation: async (_input, init) => {
      geminiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseFromEvents([
        {
          data: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        args: { repo: "teyrin/core" },
                        name: "mcp__github__list_prs",
                      },
                    },
                  ],
                  role: "model",
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              candidatesTokenCount: 10,
              promptTokenCount: 20,
              totalTokenCount: 30,
            },
          },
        },
      ]);
    },
    policy: makePolicy(
      "https://generativelanguage.googleapis.com/v1beta/models",
      "google",
      ["gemini-2.5-flash"],
    ),
  });
  const gemEvents = await collect(
    geminiAdapter.stream(
      { ...baseToolReq, model: "gemini-2.5-flash" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const gemDecls = (
    geminiBody?.tools as readonly {
      functionDeclarations: readonly { name: string }[];
    }[]
  )[0]?.functionDeclarations;
  assert.deepEqual(
    gemDecls?.map((d) => d.name),
    ["web__search", "mcp__github__list_prs"],
  );
  assert.deepEqual(
    (
      geminiBody?.toolConfig as {
        functionCallingConfig: { allowedFunctionNames: string[] };
      }
    ).functionCallingConfig.allowedFunctionNames,
    ["mcp__github__list_prs"],
  );
  const gemContents = geminiBody?.contents as readonly {
    parts: readonly Record<string, unknown>[];
  }[];
  assert.equal(
    (gemContents[1]?.parts[0]?.functionCall as { name: string }).name,
    "web__search",
  );
  assert.equal(
    (gemContents[2]?.parts[0]?.functionResponse as { name: string }).name,
    "web__search",
  );
  const gemCompleted = gemEvents.at(-1);
  assert.equal(gemCompleted?.type, "response.completed");
  if (gemCompleted?.type === "response.completed") {
    const call = gemCompleted.content.find((b) => b.type === "tool_call");
    assert.equal(
      call?.type === "tool_call" ? call.name : "",
      "mcp.github.list_prs",
    );
  }
});

test("HTTP 400/422 bad-request classifier produces closed safe reasons without leaking body text or secrets", async () => {
  const secretCanary = ["sk", "live", "canary", "secret", "9999"].join("-");
  const cases: readonly (readonly [string, string])[] = [
    [
      JSON.stringify({
        error: {
          code: "invalid_request_error",
          message: `Model Not Exist (${secretCanary})`,
        },
      }),
      "invalid_model",
    ],
    [
      JSON.stringify({
        error: {
          message: `Invalid max_tokens value, the valid range of max_tokens is [1, 8192] ${secretCanary}`,
        },
      }),
      "invalid_max_tokens",
    ],
    [
      JSON.stringify({
        error: {
          code: "context_length_exceeded",
          message: `This model's maximum context length is 128000 tokens ${secretCanary}`,
        },
      }),
      "context_length",
    ],
    [
      JSON.stringify({
        error: {
          message: `Invalid 'tools[0].function.name': string does not match '^[a-zA-Z0-9_-]+$' ${secretCanary}`,
        },
      }),
      "invalid_tool_schema",
    ],
    [
      JSON.stringify({
        error: {
          message: `Unsupported parameter: 'reasoning_effort' ${secretCanary}`,
        },
      }),
      "unsupported_parameter",
    ],
    [`Unrecognised opaque error ${secretCanary}`, "bad_request"],
  ];

  for (const [body, expectedReason] of cases) {
    assert.equal(classifyProviderBadRequest(body), expectedReason);
    const err = await createProviderHttpError(
      new Response(body, { status: 400 }),
    );
    assert.ok(err instanceof ProviderHttpError);
    assert.equal(err.status, 400);
    assert.equal(err.reason, expectedReason);
    assert.equal(err.message.includes(secretCanary), false);
    if (expectedReason === "bad_request") {
      assert.equal(err.message, "Provider request failed with status 400.");
    } else {
      assert.equal(
        err.message,
        `Provider request failed with status 400 (${expectedReason}).`,
      );
    }
  }

  // Oversized (>4 KB) error body is bounded to 4 KB without failing or leaking.
  const hugeBody = "x".repeat(16_384) + " Model Not Exist " + secretCanary;
  const boundedErr = await createProviderHttpError(
    new Response(hugeBody, { status: 400 }),
  );
  assert.equal(boundedErr.reason, "bad_request");
  assert.equal(boundedErr.message.includes(secretCanary), false);

  // Adapter surfaces the safe classified ProviderHttpError end-to-end on HTTP 400.
  const failingAdapter = createDirectDeepSeekAdapter({
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          error: {
            message: `Model Not Exist: ${secretCanary}`,
            type: "invalid_request_error",
          },
        }),
        { status: 400 },
      ),
    policy: makePolicy(
      "https://api.deepseek.com/chat/completions",
      "deepseek",
      ["deepseek-chat"],
    ),
  });
  await assert.rejects(
    collect(
      failingAdapter.stream(
        {
          contractVersion: MODEL_CONTRACT_VERSION,
          id: "err-req-1",
          messages: [
            {
              content: [{ text: "Hi", type: "text" }],
              id: "u1",
              role: "user",
              sourceTrust: "user",
            },
          ],
          model: "deepseek-chat",
          requirements: {
            dataClassifications: ["internal"],
            effectiveDataClassification: "internal",
          },
          role: "reasoner",
          taskId: "task-err-1",
        },
        { apiKey: FIXTURE_KEY },
      ),
    ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderHttpError);
      assert.equal(error.status, 400);
      assert.equal(error.reason, "invalid_model");
      assert.equal(
        error.message,
        "Provider request failed with status 400 (invalid_model).",
      );
      assert.equal(error.message.includes(secretCanary), false);
      return true;
    },
  );
});

test("stabilisation fixes: OpenAI gpt-6 max_completion_tokens & null-content cache fallback, Anthropic unsigned thinking drop, Gemini thoughtSignature on functionCall & recursive schema stripping, and image/gif parseDataUrl", async () => {
  // 1. parseDataUrl supports image/gif alongside jpeg/png/webp.
  const gifParsed = parseDataUrl("data:image/gif;base64,R0lGODlhAQABAAAAACw=");
  assert.deepEqual(gifParsed, {
    data: "R0lGODlhAQABAAAAACw=",
    mediaType: "image/gif",
  });

  // 2. OpenAI gpt-6* uses max_completion_tokens; OpenRouter cache breakpoint falls back past null-content assistant tool call.
  const capturedOpenAi: Record<string, unknown>[] = [];
  const gpt6Adapter = createBoundedProviderAdapter({
    fetchImplementation: async (_input, init) => {
      capturedOpenAi.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return sseFromEvents([
        {
          data: {
            choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
            usage: {
              completion_tokens: 1,
              prompt_tokens: 10,
              total_tokens: 11,
            },
          },
        },
        { data: "[DONE]" },
      ]);
    },
    policy: makePolicy("https://api.openai.com/v1/chat/completions", "openai", [
      "gpt-6.2-sol",
    ]),
  });
  await collect(
    gpt6Adapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-gpt6",
        messages: [
          {
            content: [{ text: "Hi", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
        ],
        model: "gpt-6.2-sol",
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
        },
        role: "reasoner",
        taskId: "task-gpt6",
      },
      { apiKey: FIXTURE_KEY },
    ),
  );
  assert.equal(capturedOpenAi[0]?.max_completion_tokens, 4_096);
  assert.equal(capturedOpenAi[0]?.max_tokens, undefined);

  let orCacheBody: Record<string, unknown> | undefined;
  const orCacheAdapter = createOpenRouterAdapter(async (_input, init) => {
    orCacheBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseFromEvents([
      {
        data: {
          choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
          usage: { completion_tokens: 1, prompt_tokens: 10, total_tokens: 11 },
        },
      },
      { data: "[DONE]" },
    ]);
  });
  await collect(
    orCacheAdapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-or-cache-null-asst",
        messages: [
          {
            content: [{ text: "Initial user question.", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
          {
            content: [
              {
                argumentsJson: '{"query":"check"}',
                id: "call-1",
                name: "fixture.search",
                type: "tool_call",
              },
            ],
            id: "a1",
            role: "assistant",
            sourceTrust: "external",
          },
          {
            content: [
              {
                content: "Result text.",
                name: "fixture.search",
                status: "success",
                toolCallId: "call-1",
                truncated: false,
                type: "tool_result",
              },
            ],
            id: "t1",
            role: "tool",
            sourceTrust: "external",
          },
        ],
        model: "anthropic/claude-sonnet-5",
        parallelToolCalls: true,
        promptCache: { enabled: true, key: "cache-fallback" },
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
          jsonSchema: true,
          toolCalling: true,
        },
        role: "reasoner",
        taskId: "task-or-cache",
        toolChoice: "auto",
        tools: [searchTool],
      },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const orMsgs = orCacheBody?.messages as readonly Record<string, unknown>[];
  // Assistant turn (index 1) has content: null, so breakpoint attaches to preceding eligible user message (index 0).
  assert.equal(orMsgs[1]?.content, null);
  assert.deepEqual(
    (orMsgs[0]?.content as readonly Record<string, unknown>[])[0]
      ?.cache_control,
    { type: "ephemeral" },
  );

  // 3. Anthropic drops unsigned thinking blocks on replay to avoid HTTP 400 after cross-provider failover.
  let anthropicReplayBody: Record<string, unknown> | undefined;
  const anthropicAdapter = createDirectAnthropicAdapter({
    fetchImplementation: async (_input, init) => {
      anthropicReplayBody = JSON.parse(String(init?.body)) as Record<
        string,
        unknown
      >;
      return sseFromEvents([
        {
          data: {
            message: { usage: { input_tokens: 10, output_tokens: 2 } },
            type: "message_start",
          },
        },
        {
          data: {
            content_block: { text: "OK", type: "text" },
            index: 0,
            type: "content_block_start",
          },
        },
        { data: { index: 0, type: "content_block_stop" } },
        {
          data: {
            delta: { stop_reason: "end_turn" },
            type: "message_delta",
            usage: { output_tokens: 2 },
          },
        },
        { data: { type: "message_stop" } },
      ]);
    },
    policy: makePolicy("https://api.anthropic.com/v1/messages", "anthropic", [
      "claude-sonnet-5",
    ]),
  });
  await collect(
    anthropicAdapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-anth-unsigned",
        messages: [
          {
            content: [{ text: "Start", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
          {
            content: [
              {
                thinking: "Unsigned thought from OpenAI/CLI.",
                type: "thinking",
              },
              {
                signature: "valid_sig_123",
                thinking: "Signed Anthropic thought.",
                type: "thinking",
              },
              { text: "Visible assistant reply.", type: "text" },
            ],
            id: "a1",
            role: "assistant",
            sourceTrust: "external",
          },
          {
            content: [{ text: "Continue", type: "text" }],
            id: "u2",
            role: "user",
            sourceTrust: "user",
          },
        ],
        model: "claude-sonnet-5",
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
        },
        role: "reasoner",
        taskId: "task-anth-unsigned",
      },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const anthMessages = anthropicReplayBody?.messages as readonly {
    content: readonly Record<string, unknown>[];
    role: string;
  }[];
  assert.deepEqual(anthMessages[1]?.content, [
    {
      signature: "valid_sig_123",
      thinking: "Signed Anthropic thought.",
      type: "thinking",
    },
    { text: "Visible assistant reply.", type: "text" },
  ]);

  // 4. Gemini preserves thoughtSignature on functionCall (not consumed by preceding text part)
  //    and recursively strips $schema, const, and additionalProperties across properties/items/anyOf/oneOf.
  let geminiBody: Record<string, unknown> | undefined;
  const geminiAdapter = createDirectGeminiAdapter({
    fetchImplementation: async (_input, init) => {
      geminiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseFromEvents([
        {
          data: {
            candidates: [
              {
                content: { parts: [{ text: "Done." }], role: "model" },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              candidatesTokenCount: 2,
              promptTokenCount: 10,
              totalTokenCount: 12,
            },
          },
        },
      ]);
    },
    policy: makePolicy(
      "https://generativelanguage.googleapis.com/v1beta/models",
      "google",
      ["gemini-3.7-flash"],
    ),
  });
  const strippedDirect = stripGeminiUnsupportedSchemaFields({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    additionalProperties: false,
    properties: {
      itemsList: {
        items: {
          additionalProperties: false,
          properties: {
            kind: { const: "item", type: "string" },
          },
          type: "object",
        },
        type: "array",
      },
      unionAny: {
        anyOf: [
          { additionalProperties: false, const: "a", type: "string" },
          { $schema: "https://example.test", type: "number" },
        ],
      },
      unionOne: {
        oneOf: [{ additionalProperties: false, const: "b", type: "string" }],
      },
    },
    type: "object",
  });
  const strippedDirectJson = JSON.stringify(strippedDirect);
  assert.equal(strippedDirectJson.includes('"$schema"'), false);
  assert.equal(strippedDirectJson.includes('"const"'), false);
  assert.equal(strippedDirectJson.includes('"additionalProperties"'), false);

  const nestedSchemaTool: ModelToolDefinition = {
    description: "Nested schema tool.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        itemsList: {
          items: {
            additionalProperties: false,
            properties: {
              kind: { type: "string" },
            },
            type: "object",
          },
          type: "array",
        },
      },
      type: "object",
    },
    name: "fixture.nested",
  };
  await collect(
    geminiAdapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-gem-sig",
        messages: [
          {
            content: [{ text: "Run nested tool", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
          {
            content: [
              { signature: "sig_for_fn", thinking: "", type: "thinking" },
              { text: "Calling the nested tool now.", type: "text" },
              {
                argumentsJson: "{}",
                id: "call-gem-1",
                name: "fixture.nested",
                type: "tool_call",
              },
            ],
            id: "a1",
            role: "assistant",
            sourceTrust: "external",
          },
          {
            content: [
              {
                content: "ok",
                name: "fixture.nested",
                status: "success",
                toolCallId: "call-gem-1",
                truncated: false,
                type: "tool_result",
              },
            ],
            id: "t1",
            role: "tool",
            sourceTrust: "external",
          },
        ],
        model: "gemini-3.7-flash",
        parallelToolCalls: true,
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
          jsonSchema: true,
          toolCalling: true,
        },
        role: "reasoner",
        taskId: "task-gem-sig",
        toolChoice: "auto",
        tools: [nestedSchemaTool],
      },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const gemContents = geminiBody?.contents as readonly {
    parts: readonly Record<string, unknown>[];
    role: string;
  }[];
  assert.equal(gemContents[1]?.parts[0]?.thoughtSignature, undefined);
  assert.equal(gemContents[1]?.parts[1]?.thoughtSignature, "sig_for_fn");
  const gemParams = (
    geminiBody?.tools as readonly {
      functionDeclarations: readonly { parameters: Record<string, unknown> }[];
    }[]
  )[0]?.functionDeclarations[0]?.parameters;
  const serializedParams = JSON.stringify(gemParams);
  assert.equal(serializedParams.includes('"$schema"'), false);
  assert.equal(serializedParams.includes('"const"'), false);
  assert.equal(serializedParams.includes('"additionalProperties"'), false);
});

test("bounded OpenAI-compatible adapter handles real proxy quirks: null error/choices/delta/function fields, empty keepalives, and trailing usage frames", async () => {
  const allModelsPolicy = makePolicy(
    "https://api.allmodels.io/oai/chat/completions",
    "allmodels",
    ["deepseek/deepseek-v4.1-flash-abliterated"],
  );

  const events = await collect(
    createBoundedProviderAdapter({
      fetchImplementation: async () =>
        sseFromEvents([
          { data: "" },
          {
            data: {
              choices: [
                {
                  delta: {
                    reasoning_content: "Let me inspect the repository.",
                    tool_calls: null,
                  },
                  finish_reason: "",
                  index: 0,
                },
              ],
              error: null,
            },
          },
          {
            data: {
              choices: [
                {
                  delta: {
                    content: "Checking the files now.",
                    tool_calls: [
                      {
                        function: { arguments: "", name: "code__workspaces" },
                        id: "call_1",
                        index: 0,
                        type: "function",
                      },
                    ],
                  },
                  finish_reason: null,
                  index: 0,
                },
              ],
              error: null,
            },
          },
          {
            data: {
              choices: [
                {
                  delta: {
                    content: null,
                    tool_calls: [
                      {
                        function: { arguments: "{}", name: null },
                        id: null,
                        index: 0,
                        type: null,
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                  index: 0,
                },
              ],
            },
          },
          {
            data: {
              choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
            },
          },
          {
            data: {
              choices: null,
              error: null,
              usage: {
                completion_tokens: 18,
                prompt_tokens: 42,
                total_tokens: 60,
              },
            },
          },
          { data: "[DONE]" },
        ]),
      policy: allModelsPolicy,
    }).stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-allmodels-quirks",
        messages: [
          {
            content: [{ text: "Review repo", type: "text" }],
            id: "u1",
            role: "user",
            sourceTrust: "user",
          },
        ],
        model: "deepseek/deepseek-v4.1-flash-abliterated",
        parallelToolCalls: true,
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
          toolCalling: true,
        },
        role: "reasoner",
        taskId: "task-allmodels-quirks",
        toolChoice: "auto",
        tools: [{ ...pingTool, name: "code.workspaces" }],
      },
      { apiKey: FIXTURE_KEY },
    ),
  );

  const completed = events.find((e) => e.type === "response.completed");
  assert.ok(completed, "expected response.completed event");
  assert.equal(completed.finishReason, "tool_call");
  assert.equal(completed.usage.promptTokens, 42);
  assert.equal(completed.usage.completionTokens, 18);
  const toolDone = events.find(
    (e) => e.type === "response.tool_call.completed",
  );
  assert.ok(toolDone && toolDone.type === "response.tool_call.completed");
  assert.equal(toolDone.toolCall.name, "code.workspaces");
  assert.equal(toolDone.toolCall.argumentsJson, "{}");
});

test("AllModels / OpenAI-compatible streaming handles keepalives, null choice index, stringified null finish_reason, object tool args, float usage, and trailing metadata", async () => {
  const allModelsPolicy = makePolicy(
    "https://api.allmodels.io/oai/chat/completions",
    "allmodels",
    ["deepseek/deepseek-v4.1-flash-abliterated"],
  );

  const baseReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-allmodels-hardened",
    messages: [
      {
        content: [{ text: "Check current UK savings rates.", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek/deepseek-v4.1-flash-abliterated",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-allmodels-hardened",
    toolChoice: "auto",
    tools: [searchTool],
  };

  const events = await collect(
    createBoundedProviderAdapter({
      fetchImplementation: async () =>
        sseFromEvents([
          { data: "ping", event: "ping" },
          { data: "keepalive", event: "keepalive" },
          { data: ": OPENROUTER PROCESSING" },
          {
            data: {
              choices: [
                {
                  delta: {
                    reasoning_details: {
                      text: "Need live UK figures first.",
                      type: "reasoning.text",
                    },
                    server_tool_calls: [],
                    web_search_calls: null,
                  },
                  finish_reason: "null",
                  index: null,
                },
              ],
              error: false,
            },
          },
          {
            data: {
              choices: [
                {
                  delta: {
                    content: "I'll check current UK numbers first.",
                    tool_calls: [
                      {
                        function: {
                          arguments: { query: "UK savings rates" },
                          name: "fixture__search",
                        },
                        id: "call_am_1",
                        index: 0,
                        type: "function",
                      },
                    ],
                  },
                  finish_reason: "none",
                  index: 0,
                },
              ],
              error: "",
            },
          },
          {
            data: {
              choices: [
                {
                  delta: {},
                  finish_reason: "function_call",
                  index: 0,
                },
              ],
              usage: {
                completion_tokens: 18.2,
                prompt_tokens: 41.5,
                prompt_tokens_details: { cached_tokens: 10.1 },
                total_tokens: 59.7,
              },
            },
          },
          {
            // Post-terminal signature metadata + empty tool_call placeholder + empty usage
            data: {
              choices: [
                {
                  delta: {
                    reasoning_details: [
                      { data: "enc_sig_01", type: "reasoning.encrypted" },
                    ],
                    tool_calls: [{ function: { arguments: "" }, index: 0 }],
                  },
                  finish_reason: "function_call",
                  index: 0,
                },
              ],
              usage: {},
            },
          },
          { data: "[DONE]" },
          {
            // Trailing usage-only accounting frame after [DONE]
            data: {
              choices: [],
              usage: {
                completion_tokens: 20,
                prompt_tokens: 42,
                total_tokens: 62,
              },
            },
          },
          { data: "[DONE]" },
        ]),
      policy: allModelsPolicy,
    }).stream(baseReq, { apiKey: FIXTURE_KEY }),
  );

  const completed = events.find((e) => e.type === "response.completed");
  assert.ok(completed && completed.type === "response.completed");
  assert.equal(completed.finishReason, "tool_call");
  assert.equal(completed.usage.promptTokens, 42);
  assert.equal(completed.usage.completionTokens, 20);
  assert.equal(completed.usage.cacheReadTokens, 11);
  assert.equal(completed.usage.totalTokens, 62);
  const thinking = completed.content.find((b) => b.type === "thinking");
  assert.ok(thinking && thinking.type === "thinking");
  assert.equal(thinking.thinking, "Need live UK figures first.");
  assert.equal(thinking.signature, "enc_sig_01");
  assert.equal(thinking.redacted, true);
  const toolDone = events.find(
    (e) => e.type === "response.tool_call.completed",
  );
  assert.ok(toolDone && toolDone.type === "response.tool_call.completed");
  assert.equal(toolDone.toolCall.name, "fixture.search");
  assert.equal(toolDone.toolCall.argumentsJson, '{"query":"UK savings rates"}');

  // Alias finish reasons ("end_turn", "eos", "max_tokens") normalise cleanly
  for (const [raw, expected] of [
    ["end_turn", "stop"],
    ["eos", "stop"],
    ["STOP", "stop"],
    ["max_tokens", "length"],
  ] as const) {
    const aliasEvents = await collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  {
                    delta: { content: "Done." },
                    finish_reason: raw,
                    index: 0,
                  },
                ],
              },
            },
            { data: "[DONE]" },
          ]),
        policy: allModelsPolicy,
      }).stream(baseReq, { apiKey: FIXTURE_KEY }),
    );
    const done = aliasEvents.at(-1);
    assert.ok(done && done.type === "response.completed");
    assert.equal(done.finishReason, expected, `raw finish_reason=${raw}`);
  }
});

test("AllModels / OpenAI-compatible infers tool_call only for complete valid tool calls on [DONE], and fails closed on truncated calls", async () => {
  const allModelsPolicy = makePolicy(
    "https://api.allmodels.io/oai/chat/completions",
    "allmodels",
    ["deepseek/deepseek-v4.1-flash-abliterated"],
  );
  const toolReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-allmodels-done-tool",
    messages: [
      {
        content: [{ text: "Search UK savings", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek/deepseek-v4.1-flash-abliterated",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-allmodels-done-tool",
    toolChoice: "auto",
    tools: [searchTool],
  };

  // Complete tool call followed directly by [DONE] without finish_reason succeeds
  const okEvents = await collect(
    createBoundedProviderAdapter({
      fetchImplementation: async () =>
        sseFromEvents([
          {
            data: {
              choices: [
                {
                  delta: { content: "Checking rates now." },
                  finish_reason: null,
                  index: 0,
                },
              ],
            },
          },
          {
            data: {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        function: {
                          arguments: '{"query":"UK savings"}',
                          name: "fixture__search",
                        },
                        id: "call_complete_1",
                        index: 0,
                        type: "function",
                      },
                    ],
                  },
                  finish_reason: null,
                  index: 0,
                },
              ],
            },
          },
          { data: "[DONE]" },
        ]),
      policy: allModelsPolicy,
    }).stream(toolReq, { apiKey: FIXTURE_KEY }),
  );
  const okDone = okEvents.at(-1);
  assert.ok(okDone && okDone.type === "response.completed");
  assert.equal(okDone.finishReason, "tool_call");

  // Truncated JSON tool call followed by [DONE] without finish_reason MUST fail closed
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          function: {
                            arguments: '{"query":"UK sav',
                            name: "fixture__search",
                          },
                          id: "call_trunc_1",
                          index: 0,
                          type: "function",
                        },
                      ],
                    },
                    finish_reason: null,
                    index: 0,
                  },
                ],
              },
            },
            { data: "[DONE]" },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /without a terminal event/,
  );
});

test("OpenAI-compatible stream accurately classifies mid-stream errors, safety filters, JSON error envelopes, and still blocks post-terminal smuggling", async () => {
  const allModelsPolicy = makePolicy(
    "https://api.allmodels.io/oai/chat/completions",
    "allmodels",
    ["deepseek/deepseek-v4.1-flash-abliterated"],
  );
  const plainReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-allmodels-errors",
    messages: [
      {
        content: [{ text: "Give UK savings plan.", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek/deepseek-v4.1-flash-abliterated",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
    },
    role: "reasoner",
    taskId: "task-allmodels-errors",
  };
  const toolReq: ModelRequest = {
    ...plainReq,
    parallelToolCalls: true,
    requirements: { ...plainReq.requirements, toolCalling: true },
    toolChoice: "auto",
    tools: [searchTool],
  };

  // 1. finish_reason: "error" without chunk.error fails closed as in-stream error even on non-tool requests with [DONE]
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  {
                    delta: { content: "Partial sentence rather" },
                    finish_reason: null,
                    index: 0,
                  },
                ],
              },
            },
            {
              data: {
                choices: [{ delta: {}, finish_reason: "error", index: 0 }],
              },
            },
            { data: "[DONE]" },
          ]),
        policy: allModelsPolicy,
      }).stream(plainReq, { apiKey: FIXTURE_KEY }),
    ),
    /Provider emitted an in-stream error\./,
  );

  // 2. String error payload or non-standard nested error object classifies as in-stream error (not invalid streaming event)
  for (const errorPayload of [
    { error: "Upstream connection reset" },
    { error: { code: 502, message: { detail: "bad gateway" } } },
  ]) {
    await assert.rejects(
      collect(
        createBoundedProviderAdapter({
          fetchImplementation: async () =>
            sseFromEvents([{ data: errorPayload }]),
          policy: allModelsPolicy,
        }).stream(toolReq, { apiKey: FIXTURE_KEY }),
      ),
      /Provider emitted an in-stream error\./,
    );
  }

  // 3. SSE event: error fails closed as in-stream error
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            { data: { message: "upstream timed out" }, event: "error" },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /Provider emitted an in-stream error\./,
  );

  // 3b. Structured provider error identifiers are surfaced without raw prose.
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  code: "insufficient_quota",
                  message: "billing secret sk-do-not-leak",
                  status: 402,
                  type: "invalid_request_error",
                },
              },
              event: "error",
            },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Provider emitted an in-stream error\./u);
      assert.match(error.message, /code: insufficient_quota/u);
      assert.match(error.message, /type: invalid_request_error/u);
      assert.match(error.message, /status: 402/u);
      assert.doesNotMatch(error.message, /sk-do-not-leak/u);
      return true;
    },
  );

  // 3c. A key-shaped error code is rejected rather than reflected to the user.
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  code: "sk-live-secret-123",
                  type: "invalid_request_error",
                },
              },
              event: "error",
            },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /sk-live-secret-123/u);
      assert.match(error.message, /type: invalid_request_error/u);
      return true;
    },
  );

  // 4. HTTP 200 application/json error envelope classifies as in-stream error
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          new Response(
            JSON.stringify({ error: { code: 503, message: "overloaded" } }),
            {
              headers: { "content-type": "application/json; charset=utf-8" },
              status: 200,
            },
          ),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /Provider emitted an in-stream error\./,
  );

  // 5. finish_reason: "content_filter" reports filtered stream rather than malformed stream
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  {
                    delta: { content: "Partial sentence rather" },
                    finish_reason: "content_filter",
                    index: 0,
                  },
                ],
              },
            },
            { data: "[DONE]" },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /Provider filtered the response stream\./,
  );

  // 6. Populated forbidden server tool field still fails closed
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  {
                    delta: { web_search_calls: [{ id: "srv-1" }] },
                    finish_reason: "stop",
                    index: 0,
                  },
                ],
              },
            },
            { data: "[DONE]" },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /Provider emitted an invalid streaming event\./,
  );

  // 7. Real text output after [DONE] still fails closed
  await assert.rejects(
    collect(
      createBoundedProviderAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                choices: [
                  { delta: { content: "Done." }, finish_reason: "stop" },
                ],
              },
            },
            { data: "[DONE]" },
            {
              data: {
                choices: [{ delta: { content: "smuggled" } }],
              },
            },
          ]),
        policy: allModelsPolicy,
      }).stream(toolReq, { apiKey: FIXTURE_KEY }),
    ),
    /after a stream terminal marker/,
  );
});

test("A1-03: Anthropic and Gemini streams wire summariseProviderStreamError and drop hostile tokens", async () => {
  const anthropicPolicy = makePolicy(
    "https://api.anthropic.com/v1/messages",
    "anthropic",
    ["claude-sonnet-4-5"],
  );
  const baseReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-stream-error-test",
    messages: [
      {
        content: [{ text: "Say hello.", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "claude-sonnet-4-5",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
    },
    role: "reasoner",
    taskId: "task-stream-error-test",
  };
  await assert.rejects(
    collect(
      createDirectAnthropicAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  message: "Overloaded sk-ant-do-not-leak",
                  type: "overloaded_error",
                },
                type: "error",
              },
              event: "error",
            },
          ]),
        policy: anthropicPolicy,
      }).stream(baseReq, { apiKey: FIXTURE_KEY }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "Provider emitted an in-stream error. (type: overloaded_error)",
      );
      return true;
    },
  );

  await assert.rejects(
    collect(
      createDirectAnthropicAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  message: "secret prose",
                  type: "sk_live_hostile",
                },
                type: "error",
              },
              event: "error",
            },
          ]),
        policy: anthropicPolicy,
      }).stream(baseReq, { apiKey: FIXTURE_KEY }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Provider emitted an in-stream error.");
      return true;
    },
  );

  const geminiPolicy = makePolicy(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    "google",
    ["gemini-2.5-flash"],
  );
  await assert.rejects(
    collect(
      createDirectGeminiAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  code: 429,
                  message: "Quota exhausted AIzaSecretKey",
                  status: "RESOURCE_EXHAUSTED",
                },
              },
            },
          ]),
        policy: geminiPolicy,
      }).stream(
        {
          ...baseReq,
          model: "gemini-2.5-flash",
        },
        { apiKey: FIXTURE_KEY },
      ),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "Provider emitted an in-stream error. (code: 429; status: resource_exhausted)",
      );
      return true;
    },
  );

  await assert.rejects(
    collect(
      createDirectGeminiAdapter({
        fetchImplementation: async () =>
          sseFromEvents([
            {
              data: {
                error: {
                  code: 999,
                  message: "secret",
                  status: "ghp_secret_token",
                },
              },
            },
          ]),
        policy: geminiPolicy,
      }).stream(
        {
          ...baseReq,
          model: "gemini-2.5-flash",
        },
        { apiKey: FIXTURE_KEY },
      ),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Provider emitted an in-stream error.");
      return true;
    },
  );
});

test("OpenRouter streams accept >64KB encrypted thinking signatures and safely skip signatures above 1MB", async () => {
  const sigReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-thinking-signature-test",
    messages: [
      {
        content: [{ text: "Say hello.", type: "text" }],
        id: "u1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "anthropic/claude-sonnet-4",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
    },
    role: "reasoner",
    taskId: "task-thinking-signature-test",
  };
  const longValidSig = "s".repeat(80_000);
  const eventsValid = await collect(
    createOpenRouterAdapter(async () =>
      sseFromEvents([
        {
          data: {
            choices: [
              {
                delta: {
                  reasoning_details: [
                    { data: longValidSig, type: "reasoning.encrypted" },
                  ],
                },
              },
            ],
          },
        },
        {
          data: {
            choices: [{ delta: { content: "Done." }, finish_reason: "stop" }],
          },
        },
      ]),
    ).stream(sigReq, { apiKey: FIXTURE_KEY }),
  );
  const completedValid = eventsValid.find(
    (event) => event.type === "response.completed",
  );
  assert.ok(completedValid && completedValid.type === "response.completed");
  assert.equal(
    completedValid.content.find((b) => b.type === "thinking")?.signature,
    longValidSig,
  );

  // Empty / unparseable encrypted signature metadata completes safely without crashing.
  const eventsEmptySig = await collect(
    createOpenRouterAdapter(async () =>
      sseFromEvents([
        {
          data: {
            choices: [
              {
                delta: {
                  reasoning_details: [
                    { data: "", signature: "", type: "reasoning.encrypted" },
                  ],
                },
              },
            ],
          },
        },
        {
          data: {
            choices: [
              {
                delta: { content: "Still completes." },
                finish_reason: "stop",
              },
            ],
          },
        },
      ]),
    ).stream(sigReq, { apiKey: FIXTURE_KEY }),
  );
  const completedEmpty = eventsEmptySig.find(
    (event) => event.type === "response.completed",
  );
  assert.ok(completedEmpty && completedEmpty.type === "response.completed");
  assert.equal(
    completedEmpty.content.find((b) => b.type === "text")?.text,
    "Still completes.",
  );
});

test("createProviderHttpError captures bounded Retry-After delays on 429 and 503 responses", async () => {
  const errSeconds = await createProviderHttpError(
    new Response("rate limited", {
      headers: { "Retry-After": "15" },
      status: 429,
    }),
  );
  assert.equal(errSeconds.status, 429);
  assert.equal(errSeconds.retryAfterMs, 15_000);

  const errClamped = await createProviderHttpError(
    new Response("overloaded", {
      headers: { "Retry-After": "600" },
      status: 503,
    }),
  );
  assert.equal(errClamped.status, 503);
  assert.equal(errClamped.retryAfterMs, 60_000);

  const errInvalid = await createProviderHttpError(
    new Response("rate limited", {
      headers: { "Retry-After": "not-a-number" },
      status: 429,
    }),
  );
  assert.equal(errInvalid.retryAfterMs, undefined);
});

test("lighter reasoning reaches DeepSeek's own service and no other host", async () => {
  const send = async (
    url: string,
    profileId: string,
    reasoningEffort?: "high" | "low",
    model = "deepseek-flash",
  ): Promise<Record<string, unknown>> => {
    let body: Record<string, unknown> = {};
    const adapter = createBoundedProviderAdapter({
      fetchImplementation: async (_input, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "Content-Type": "text/event-stream" }, status: 200 },
        );
      },
      policy: makePolicy(url, profileId, [model]),
    });
    for await (const _event of adapter.stream(
      {
        contractVersion: MODEL_CONTRACT_VERSION,
        id: "req-deepseek-effort",
        messages: [
          {
            content: [{ text: "Add a test", type: "text" }],
            id: "msg_user_1",
            role: "user",
            sourceTrust: "user",
          },
        ],
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        requirements: {
          dataClassifications: ["internal"],
          effectiveDataClassification: "internal",
        },
        role: "reasoner",
        taskId: "task-deepseek-effort",
      },
      { apiKey: FIXTURE_KEY },
    ))
      void _event;
    return body;
  };
  const direct = "https://api.deepseek.com/chat/completions";
  assert.equal(
    (await send(direct, "deepseek", "low"))["reasoning_effort"],
    "low",
  );
  assert.equal("reasoning_effort" in (await send(direct, "deepseek")), false);
  // Its own setting is already high, so asking again would add nothing.
  assert.equal(
    "reasoning_effort" in (await send(direct, "deepseek", "high")),
    false,
  );
  // AllModels thinks hard by default too, but a few models there refuse "low".
  const allModels = "https://api.allmodels.io/oai/chat/completions";
  for (const [model, expected] of [
    ["deepseek/deepseek-v4.1-flash-abliterated", "low"],
    ["z-ai/glm-5.3-flash-abliterated", "low"],
    ["moonshotai/kimi-k3.1-pro-abliterated:nitro", "low"],
    ["qwen/qwen3.8-27b-abliterated", undefined],
    ["amazon/ergo-abliterated", undefined],
    ["deepseek/deepseek-v4.1-flash-ultrafast", undefined],
  ] as const) {
    const body = await send(allModels, "allmodels", "low", model);
    assert.equal(body["reasoning_effort"], expected, model);
  }
  const openRouter = "https://openrouter.ai/api/v1/chat/completions";
  for (const effort of ["low", "high"] as const) {
    assert.deepEqual(
      (await send(openRouter, "openrouter", effort))["reasoning"],
      { effort },
    );
  }
  assert.equal(
    "reasoning_effort" in
      (await send(
        "https://api.together.xyz/v1/chat/completions",
        "together",
        "low",
      )),
    false,
  );
});

test("Direct DeepSeek thinking-capable models echo empty reasoning_content on assistant tool-call turns", async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const deepseekPolicy = makePolicy(
    "https://api.deepseek.com/chat/completions",
    "deepseek",
    ["deepseek-flash", "deepseek-chat"],
  );
  const req: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-deepseek-reasoning-content",
    messages: [
      {
        content: [{ text: "Check README", type: "text" }],
        id: "msg_user_1",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [
          {
            argumentsJson: '{"path":"README.md"}',
            id: "call_ds_1",
            name: "code.read",
            type: "tool_call",
          },
        ],
        id: "msg_asst_1",
        role: "assistant",
        sourceTrust: "external",
      },
      {
        content: [
          {
            content: "ok",
            name: "code.read",
            status: "success",
            toolCallId: "call_ds_1",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "msg_tool_1",
        role: "tool",
        sourceTrust: "external",
      },
    ],
    model: "deepseek-flash",
    parallelToolCalls: true,
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      toolCalling: true,
    },
    role: "reasoner",
    taskId: "task-deepseek-reasoning-content",
    toolChoice: "auto",
    tools: [
      {
        description: "Read a workspace file",
        inputSchema: {
          additionalProperties: false,
          properties: { path: { type: "string" } },
          required: ["path"],
          type: "object",
        },
        name: "code.read",
      },
    ],
  };
  await collect(
    createBoundedProviderAdapter({
      fetchImplementation: async (_url, init) => {
        capturedBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return sseFromEvents([
          {
            data: {
              choices: [
                {
                  delta: { content: "Done." },
                  finish_reason: "stop",
                },
              ],
            },
          },
        ]);
      },
      policy: deepseekPolicy,
    }).stream(req, { apiKey: FIXTURE_KEY }),
  );
  const sentMessages = (capturedBodies[0]?.messages ?? []) as Array<
    Record<string, unknown>
  >;
  const assistantTurn = sentMessages.find((m) => m.role === "assistant");
  assert.ok(assistantTurn, "expected assistant turn in request body");
  assert.equal(assistantTurn.reasoning_content, "");
});

test("DeepSeek prompt_cache_hit_tokens maps to cacheReadTokens across streaming and non-streaming usage extraction", async () => {
  const deepSeekUsage = {
    completion_tokens: 200,
    prompt_cache_hit_tokens: 9500,
    prompt_cache_miss_tokens: 500,
    prompt_tokens: 10000,
    total_tokens: 10200,
  };

  // Non-streaming / standalone usage extraction
  const standaloneUsage = normaliseOpenAiUsage(deepSeekUsage);
  assert.deepEqual(standaloneUsage, {
    cacheReadTokens: 9500,
    completionTokens: 200,
    promptTokens: 10000,
    totalTokens: 10200,
  });

  // prompt_tokens_details.cached_tokens takes precedence when present
  const preferredDetailsUsage = normaliseOpenAiUsage({
    ...deepSeekUsage,
    prompt_tokens_details: { cached_tokens: 400 },
  });
  assert.equal(preferredDetailsUsage.cacheReadTokens, 400);

  // Cold cache (0 hits) is preserved; negative invalid values are ignored
  assert.equal(
    normaliseOpenAiUsage({
      completion_tokens: 50,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 10000,
      prompt_tokens: 10000,
      total_tokens: 10050,
    }).cacheReadTokens,
    0,
  );
  assert.equal(
    normaliseOpenAiUsage({
      completion_tokens: 50,
      prompt_cache_hit_tokens: -1,
      prompt_tokens: 10000,
      total_tokens: 10050,
    }).cacheReadTokens,
    undefined,
  );

  // Bounded streaming DeepSeek adapter
  const deepseekPolicy = makePolicy(
    "https://api.deepseek.com/chat/completions",
    "deepseek",
    ["deepseek-flash"],
  );
  const req: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-deepseek-cache-hit-tokens",
    messages: [
      {
        content: [{ text: "Summarise changes", type: "text" }],
        id: "msg_user_cache",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek-flash",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
    },
    role: "reasoner",
    taskId: "task-deepseek-cache-hit-tokens",
  };
  const deepSeekStreamFetch = async () =>
    sseFromEvents([
      {
        data: {
          choices: [
            { delta: { content: "All checks pass." }, finish_reason: null },
          ],
        },
      },
      {
        data: {
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: deepSeekUsage,
        },
      },
      { data: "[DONE]" },
    ]);

  const boundedEvents = await collect(
    createDirectDeepSeekAdapter({
      fetchImplementation: deepSeekStreamFetch,
      policy: deepseekPolicy,
    }).stream(req, { apiKey: FIXTURE_KEY }),
  );
  const boundedCompleted = boundedEvents.find(
    (event) => event.type === "response.completed",
  );
  assert.ok(boundedCompleted && boundedCompleted.type === "response.completed");
  assert.equal(boundedCompleted.usage.cacheReadTokens, 9500);
  assert.equal(boundedCompleted.usage.promptTokens, 10000);
  assert.equal(boundedCompleted.usage.completionTokens, 200);
  assert.equal(boundedCompleted.usage.totalTokens, 10200);

  // Unbounded OpenAI-compatible streaming adapter
  const genericEvents = await collect(
    createGenericOpenAiCompatibleAdapter(
      {
        endpoint: "https://api.deepseek.com/chat/completions",
        id: "deepseek",
      },
      deepSeekStreamFetch,
    ).stream(req, { apiKey: FIXTURE_KEY }),
  );
  const genericCompleted = genericEvents.find(
    (event) => event.type === "response.completed",
  );
  assert.ok(genericCompleted && genericCompleted.type === "response.completed");
  assert.equal(genericCompleted.usage.cacheReadTokens, 9500);

  // Discounted spend calculation reflects DeepSeek cache hits (~95% cached)
  const discountedCost = usageCostUsd(boundedCompleted.usage, {
    cacheReadPerMillionTokens: 0.028,
    completionPerMillionTokens: 0.42,
    promptPerMillionTokens: 0.28,
  });
  const uncachedCost = usageCostUsd(
    { completionTokens: 200, promptTokens: 10000 },
    {
      cacheReadPerMillionTokens: 0.028,
      completionPerMillionTokens: 0.42,
      promptPerMillionTokens: 0.28,
    },
  );
  assert.ok(
    discountedCost < uncachedCost * 0.2,
    `expected cached DeepSeek cost (${discountedCost}) to be < 20% of uncached (${uncachedCost})`,
  );
});

test("Cloud SSE streams enforce per-chunk idle timeout, reset across active chunks, and honour outer wall-clock cap", async () => {
  assert.equal(DEFAULT_CLOUD_STREAM_IDLE_TIMEOUT_MS, 75_000);

  const basePolicy = makePolicy(
    "https://api.deepseek.com/chat/completions",
    "deepseek",
    ["deepseek-flash"],
  );
  const prodTimeoutPolicy: ModelExecutionPolicyV2 = {
    ...basePolicy,
    limits: {
      ...basePolicy.limits,
      timeoutMs: 300_000,
    },
  };
  const req: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req-cloud-sse-idle-timeout",
    messages: [
      {
        content: [{ text: "Stream output", type: "text" }],
        id: "msg_user_idle",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek-flash",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
    },
    role: "reasoner",
    taskId: "task-cloud-sse-idle-timeout",
  };

  assert.throws(
    () =>
      createDirectDeepSeekAdapter({
        cloudIdleTimeoutMs: 0,
        policy: prodTimeoutPolicy,
      }),
    /cloudIdleTimeoutMs must be a positive integer/,
  );

  // 1. Mid-stream stall aborts cleanly on the idle timeout rather than hanging until 300s
  const stalledCloudAdapter = createDirectDeepSeekAdapter({
    cloudIdleTimeoutMs: 60,
    fetchImplementation: async (_url, init) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`,
            ),
          );
          init?.signal?.addEventListener(
            "abort",
            () => {
              try {
                controller.error(init.signal?.reason ?? new Error("aborted"));
              } catch {
                // ignore if already closed
              }
            },
            { once: true },
          );
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    },
    policy: prodTimeoutPolicy,
  });

  const stallStartedAt = Date.now();
  await assert.rejects(
    collect(stalledCloudAdapter.stream(req, { apiKey: FIXTURE_KEY })),
    /^Error: Provider request timed out\.$/u,
  );
  const stallElapsedMs = Date.now() - stallStartedAt;
  assert.ok(
    stallElapsedMs < 1_500,
    `expected cloud SSE stall to abort promptly on idle timeout, took ${stallElapsedMs}ms`,
  );

  // 2. Active cloud stream emitting chunks within the idle window succeeds even past total > idleTimeoutMs
  const activeCloudAdapter = createDirectDeepSeekAdapter({
    cloudIdleTimeoutMs: 90,
    fetchImplementation: async () => {
      const encoder = new TextEncoder();
      const frames = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "from " }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "DeepSeek" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ];
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index >= frames.length) {
            controller.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 35));
          controller.enqueue(encoder.encode(frames[index++]!));
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    },
    policy: prodTimeoutPolicy,
  });

  const activeEvents = await collect(
    activeCloudAdapter.stream(
      { ...req, id: "req-cloud-sse-active" },
      { apiKey: FIXTURE_KEY },
    ),
  );
  const activeCompleted = activeEvents.find(
    (event) => event.type === "response.completed",
  );
  assert.ok(activeCompleted && activeCompleted.type === "response.completed");
  assert.deepEqual(
    activeCompleted.content
      .filter((block) => block.type === "text")
      .map((block) => block.text),
    ["Hello from DeepSeek"],
  );

  // 3. Outer wall-clock cap (including tighter caller maxWallClockMs) still aborts endless slow drips
  const endlessDripAdapter = createDirectDeepSeekAdapter({
    cloudIdleTimeoutMs: 80,
    fetchImplementation: async (_url, init) => {
      const encoder = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            try {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "." }, finish_reason: null }] })}\n\n`,
                ),
              );
            } catch {
              if (timer !== undefined) clearInterval(timer);
            }
          }, 25);
          init?.signal?.addEventListener(
            "abort",
            () => {
              if (timer !== undefined) clearInterval(timer);
              try {
                controller.error(init.signal?.reason ?? new Error("aborted"));
              } catch {
                // ignore
              }
            },
            { once: true },
          );
        },
        cancel() {
          if (timer !== undefined) clearInterval(timer);
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    },
    policy: prodTimeoutPolicy,
  });

  const dripStartedAt = Date.now();
  await assert.rejects(
    collect(
      endlessDripAdapter.stream(
        { ...req, id: "req-cloud-sse-outer-cap" },
        { apiKey: FIXTURE_KEY },
        { maxWallClockMs: 110 },
      ),
    ),
    /^Error: Provider request timed out\.$/u,
  );
  const dripElapsedMs = Date.now() - dripStartedAt;
  assert.ok(
    dripElapsedMs < 1_500,
    `expected outer maxWallClockMs cap to abort endless drip promptly, took ${dripElapsedMs}ms`,
  );
});
