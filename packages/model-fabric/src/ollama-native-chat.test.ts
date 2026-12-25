import assert from "node:assert/strict";
import test from "node:test";

import { createOllamaChatFetch } from "./ollama-native-chat.js";

const URL_V1 = "http://127.0.0.1:11434/v1/chat/completions";

function ollama(options: {
  readonly loaded?: number;
  readonly lines?: readonly unknown[];
  readonly parameters?: string;
  readonly running?: boolean;
  readonly status?: number;
}) {
  const sent: { body: Record<string, unknown>; path: string }[] = [];
  const fetchImplementation = (async (input: URL | string, init) => {
    const path = new URL(String(input)).pathname;
    sent.push({
      body: init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {},
      path,
    });
    if (path === "/api/ps") {
      if (options.running === false) {
        return Response.json({ error: "Unexpected endpoint" });
      }
      return Response.json({
        models: options.loaded
          ? [{ context_length: options.loaded, name: "small:latest" }]
          : [],
      });
    }
    if (path === "/api/show") {
      return Response.json({
        model_info: { "qwen3.context_length": 40_960 },
        parameters: options.parameters ?? "",
      });
    }
    if (path === "/api/chat") {
      if (options.status) {
        return Response.json(
          { error: "out of memory" },
          { status: options.status },
        );
      }
      const text = (options.lines ?? [])
        .map((line) => JSON.stringify(line))
        .join("\n");
      // Split mid-line, as a network does.
      const bytes = new TextEncoder().encode(text);
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let at = 0; at < bytes.length; at += 17) {
              controller.enqueue(bytes.slice(at, at + 17));
            }
            controller.close();
          },
        }),
      );
    }
    return new Response("as it was");
  }) as typeof fetch;
  return { fetchImplementation, sent };
}

const ask = (
  server: ReturnType<typeof ollama>,
  body: Record<string, unknown> = {},
  wanted = 16_384,
) =>
  createOllamaChatFetch({
    contextTokensFor: () => wanted,
    fetchImplementation: server.fetchImplementation,
  })(URL_V1, {
    body: JSON.stringify({
      max_tokens: 500,
      messages: [{ content: "Hello £", role: "user" }],
      model: "small",
      stream: true,
      ...body,
    }),
    method: "POST",
  });

const chatBody = (server: ReturnType<typeof ollama>) =>
  server.sent.find((call) => call.path === "/api/chat")?.body as {
    messages: Record<string, unknown>[];
    options: { num_ctx: number; num_predict: number };
    think?: boolean;
    tools?: unknown[];
  };

test("asks Ollama for the room Teyrin plans on, and hands back a completion stream", async () => {
  const server = ollama({
    lines: [
      { message: { content: "", thinking: "Hm" }, model: "small" },
      { message: { content: "Costs £5" }, model: "small" },
      {
        message: {
          tool_calls: [
            { function: { arguments: { path: "a.txt" }, name: "read" } },
            { function: { arguments: {}, name: "list" } },
          ],
        },
        model: "small",
      },
      {
        done: true,
        done_reason: "stop",
        eval_count: 7,
        message: { content: "" },
        model: "small",
        prompt_eval_count: 90,
      },
    ],
  });
  const text = await (await ask(server, { tools: [{ a: 1 }] })).text();
  assert.equal(chatBody(server).options.num_ctx, 16_384);
  assert.equal(chatBody(server).options.num_predict, 500);
  assert.deepEqual(chatBody(server).tools, [{ a: 1 }]);
  assert.match(text, /"reasoning":"Hm"/u);
  assert.match(text, /"content":"Costs £5"/u);
  assert.match(text, /"arguments":"\{\\"path\\":\\"a.txt\\"\}"/u);
  assert.match(text, /"index":1,"type":"function"/u);
  assert.match(text, /"finish_reason":"tool_calls"/u);
  assert.match(text, /"prompt_tokens":90/u);
  assert.match(text, /data: \[DONE\]\n\n$/u);
});

test("keeps a loaded model's size when it is big enough, and a size the person chose", async () => {
  const loaded = ollama({ loaded: 32_768 });
  await ask(loaded);
  assert.equal(chatBody(loaded).options.num_ctx, 32_768);

  const small = ollama({ loaded: 4_096 });
  await ask(small);
  assert.equal(chatBody(small).options.num_ctx, 16_384);

  const chosen = ollama({
    parameters: "top_k 20\nnum_ctx                24576",
  });
  await ask(chosen);
  assert.equal(chatBody(chosen).options.num_ctx, 24_576);

  const tooMuch = ollama({});
  await ask(tooMuch, {}, 100_000);
  assert.equal(chatBody(tooMuch).options.num_ctx, 40_960);
});

test("carries tool results, pictures and thinking choices across", async () => {
  const server = ollama({});
  await ask(server, {
    messages: [
      {
        content: [
          { text: "Look", type: "text" },
          {
            image_url: { url: "data:image/png;base64,QUJD" },
            type: "image_url",
          },
        ],
        role: "user",
      },
      {
        content: null,
        role: "assistant",
        tool_calls: [
          { function: { arguments: '{"a":1}', name: "read" }, id: "c1" },
        ],
      },
      { content: "ok", name: "read", role: "tool", tool_call_id: "c1" },
    ],
    reasoning_effort: "none",
  });
  const body = chatBody(server);
  assert.equal(body.think, false);
  assert.deepEqual(body.messages, [
    { content: "Look", images: ["QUJD"], role: "user" },
    {
      content: "",
      role: "assistant",
      tool_calls: [
        { function: { arguments: { a: 1 }, name: "read" }, id: "c1" },
      ],
    },
    { content: "ok", role: "tool", tool_call_id: "c1", tool_name: "read" },
  ]);
});

test("leaves other servers and requests it can't carry alone, and reports faults", async () => {
  const other = ollama({ running: false });
  assert.equal(await (await ask(other)).text(), "as it was");
  assert.ok(!other.sent.some((call) => call.path === "/api/chat"));

  const remotePicture = ollama({});
  const messages = [
    {
      content: [
        { image_url: { url: "https://example.test/a.png" }, type: "image_url" },
      ],
      role: "user",
    },
  ];
  assert.equal(
    await (await ask(remotePicture, { messages })).text(),
    "as it was",
  );

  const failing = await ask(ollama({ status: 500 }));
  assert.equal(failing.status, 500);
  assert.deepEqual(await failing.json(), {
    error: { message: "out of memory" },
  });
});
