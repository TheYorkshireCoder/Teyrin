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

test("aborts a stalled Qwen 3.5 thinking-only stream and retries once with think: false", async () => {
  const chatCalls: {
    readonly aborted: () => boolean;
    readonly body: Record<string, unknown>;
  }[] = [];
  const encoder = new TextEncoder();

  const fetchImplementation = (async (input: URL | string, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/ps") {
      return Response.json({
        models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
      });
    }
    if (path === "/api/chat") {
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      let wasAborted = init?.signal?.aborted === true;
      init?.signal?.addEventListener(
        "abort",
        () => {
          wasAborted = true;
        },
        { once: true },
      );
      const attemptIndex = chatCalls.length;
      chatCalls.push({ aborted: () => wasAborted, body: parsedBody });

      if (attemptIndex === 0) {
        let timer: ReturnType<typeof setInterval> | undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              if (timer !== undefined) clearInterval(timer);
            },
            start(controller) {
              const pushThinking = () => {
                if (wasAborted) {
                  if (timer !== undefined) clearInterval(timer);
                  return;
                }
                try {
                  controller.enqueue(
                    encoder.encode(
                      `${JSON.stringify({
                        message: {
                          content: "",
                          thinking: "still pondering...",
                        },
                        model: "qwen3.5:9b",
                      })}\n`,
                    ),
                  );
                } catch {
                  if (timer !== undefined) clearInterval(timer);
                }
              };
              pushThinking();
              timer = setInterval(pushThinking, 12);
              init?.signal?.addEventListener(
                "abort",
                () => {
                  if (timer !== undefined) clearInterval(timer);
                  try {
                    controller.error(
                      init.signal?.reason ?? new Error("aborted"),
                    );
                  } catch {
                    // ignore
                  }
                },
                { once: true },
              );
            },
          }),
        );
      }

      const lines = [
        {
          message: { content: "Dogs are welcome in the grounds." },
          model: "qwen3.5:9b",
        },
        {
          done: true,
          done_reason: "stop",
          eval_count: 11,
          message: { content: "" },
          model: "qwen3.5:9b",
          prompt_eval_count: 42,
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n");
      return new Response(lines);
    }
    return new Response("unexpected", { status: 404 });
  }) as typeof fetch;

  const ollamaFetch = createOllamaChatFetch({
    contextTokensFor: () => 16_384,
    fetchImplementation,
    thinkingStallTimeoutMs: 40,
  });

  const response = await ollamaFetch(URL_V1, {
    body: JSON.stringify({
      max_tokens: 500,
      messages: [{ content: "Can dogs go to Alnwick Castle?", role: "user" }],
      model: "qwen3.5:9b",
      stream: true,
    }),
    method: "POST",
  });
  const text = await response.text();

  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[0]?.aborted(), true);
  assert.equal(chatCalls[0]?.body["think"], undefined);
  assert.equal(chatCalls[1]?.body["think"], false);
  assert.deepEqual(
    (chatCalls[1]?.body["options"] as Record<string, unknown>)["num_ctx"],
    16_384,
  );
  assert.match(text, /"content":"Dogs are welcome in the grounds\."/u);
  assert.match(text, /"finish_reason":"stop"/u);
  assert.match(text, /data: \[DONE\]\n\n$/u);
});

test("thinking-stall safeguard never retries on user cancellation, started answer, or disabled thinking", async () => {
  const encoder = new TextEncoder();

  // 1. User cancellation via AbortSignal
  {
    let chatCalls = 0;
    const fetchImplementation = (async (input: URL | string, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/ps") {
        return Response.json({
          models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
        });
      }
      if (path === "/api/chat") {
        chatCalls += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "", thinking: "thinking..." },
                    model: "qwen3.5:9b",
                  })}\n`,
                ),
              );
              init?.signal?.addEventListener(
                "abort",
                () => {
                  try {
                    controller.error(
                      init.signal?.reason ?? new Error("cancelled"),
                    );
                  } catch {
                    // ignore
                  }
                },
                { once: true },
              );
            },
          }),
        );
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

    const userAbort = new AbortController();
    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation,
      thinkingStallTimeoutMs: 120,
    });
    const response = await ollamaFetch(URL_V1, {
      body: JSON.stringify({
        messages: [{ content: "Hi", role: "user" }],
        model: "qwen3.5:9b",
        stream: true,
      }),
      method: "POST",
      signal: userAbort.signal,
    });
    setTimeout(() => userAbort.abort(new Error("user stopped")), 20);
    await assert.rejects(() => response.text(), /user stopped|cancelled/i);
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(chatCalls, 1);
  }

  // 2. Answer content already started streaming -> never retries
  {
    let chatCalls = 0;
    const fetchImplementation = (async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/ps") {
        return Response.json({
          models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
        });
      }
      if (path === "/api/chat") {
        chatCalls += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "", thinking: "short thought" },
                    model: "qwen3.5:9b",
                  })}\n`,
                ),
              );
              await new Promise((resolve) => setTimeout(resolve, 10));
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "Yes, " },
                    model: "qwen3.5:9b",
                  })}\n`,
                ),
              );
              await new Promise((resolve) => setTimeout(resolve, 70));
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "open daily." },
                    model: "qwen3.5:9b",
                  })}\n${JSON.stringify({
                    done: true,
                    done_reason: "stop",
                    eval_count: 4,
                    message: { content: "" },
                    model: "qwen3.5:9b",
                    prompt_eval_count: 10,
                  })}\n`,
                ),
              );
              controller.close();
            },
          }),
        );
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation,
      thinkingStallTimeoutMs: 35,
    });
    const text = await (
      await ollamaFetch(URL_V1, {
        body: JSON.stringify({
          messages: [{ content: "Open?", role: "user" }],
          model: "qwen3.5:9b",
          stream: true,
        }),
        method: "POST",
      })
    ).text();
    assert.equal(chatCalls, 1);
    assert.match(text, /"content":"Yes, "/u);
    assert.match(text, /"content":"open daily\."/u);
  }

  // 3. Thinking already disabled (reasoning_effort: "none") -> never retries
  {
    const bodies: Record<string, unknown>[] = [];
    const fetchImplementation = (async (input: URL | string, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/ps") {
        return Response.json({
          models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
        });
      }
      if (path === "/api/chat") {
        bodies.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "", thinking: "unexpected thought" },
                    model: "qwen3.5:9b",
                  })}\n`,
                ),
              );
              await new Promise((resolve) => setTimeout(resolve, 65));
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "Direct reply" },
                    model: "qwen3.5:9b",
                  })}\n${JSON.stringify({
                    done: true,
                    done_reason: "stop",
                    eval_count: 2,
                    message: { content: "" },
                    model: "qwen3.5:9b",
                    prompt_eval_count: 8,
                  })}\n`,
                ),
              );
              controller.close();
            },
          }),
        );
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation,
      thinkingStallTimeoutMs: 30,
    });
    const text = await (
      await ollamaFetch(URL_V1, {
        body: JSON.stringify({
          messages: [{ content: "Quick question", role: "user" }],
          model: "qwen3.5:9b",
          reasoning_effort: "none",
          stream: true,
        }),
        method: "POST",
      })
    ).text();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]?.["think"], false);
    assert.match(text, /"content":"Direct reply"/u);
  }

  // 4. Single retry cap: if the retry also emits slow thinking before answering, never retry a third time
  {
    const bodies: Record<string, unknown>[] = [];
    const fetchImplementation = (async (input: URL | string, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/ps") {
        return Response.json({
          models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
        });
      }
      if (path === "/api/chat") {
        const attempt = bodies.length;
        bodies.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              if (attempt === 0) {
                controller.enqueue(
                  encoder.encode(
                    `${JSON.stringify({
                      message: { content: "", thinking: "stalled" },
                      model: "qwen3.5:9b",
                    })}\n`,
                  ),
                );
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    try {
                      controller.error(
                        init.signal?.reason ?? new Error("aborted"),
                      );
                    } catch {
                      // ignore
                    }
                  },
                  { once: true },
                );
                return;
              }
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "", thinking: "retry-thought" },
                    model: "qwen3.5:9b",
                  })}\n`,
                ),
              );
              await new Promise((resolve) => setTimeout(resolve, 65));
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "Recovered once" },
                    model: "qwen3.5:9b",
                  })}\n${JSON.stringify({
                    done: true,
                    done_reason: "stop",
                    eval_count: 3,
                    message: { content: "" },
                    model: "qwen3.5:9b",
                    prompt_eval_count: 9,
                  })}\n`,
                ),
              );
              controller.close();
            },
          }),
        );
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation,
      thinkingStallTimeoutMs: 30,
    });
    const text = await (
      await ollamaFetch(URL_V1, {
        body: JSON.stringify({
          messages: [{ content: "Retry once", role: "user" }],
          model: "qwen3.5:9b",
          stream: true,
        }),
        method: "POST",
      })
    ).text();
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]?.["think"], undefined);
    assert.equal(bodies[1]?.["think"], false);
    assert.match(text, /"content":"Recovered once"/u);
  }
});

test("standalone createOllamaChatFetch preserves extended thinking on high-effort and thinkingStallTimeoutMs: 0 requests", async () => {
  const encoder = new TextEncoder();

  const makeExtendedThinkingFetch = (bodies: Record<string, unknown>[]) =>
    (async (input: URL | string, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/ps") {
        return Response.json({
          models: [{ context_length: 16_384, name: "qwen3.5:9b" }],
        });
      }
      if (path === "/api/chat") {
        bodies.push(
          JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const thought of [
                "Tracing Python loop... ",
                "Measuring string concatenation... ",
                "Building O(n) alternative... ",
              ]) {
                if (init?.signal?.aborted) {
                  controller.error(init.signal.reason ?? new Error("aborted"));
                  return;
                }
                controller.enqueue(
                  encoder.encode(
                    `${JSON.stringify({
                      message: { content: "", thinking: thought },
                      model: "qwen3.5:9b",
                    })}\n`,
                  ),
                );
                await new Promise((resolve) => setTimeout(resolve, 30));
              }
              if (init?.signal?.aborted) {
                controller.error(init.signal.reason ?? new Error("aborted"));
                return;
              }
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    message: { content: "Use ''.join(parts)." },
                    model: "qwen3.5:9b",
                  })}\n${JSON.stringify({
                    done: true,
                    done_reason: "stop",
                    eval_count: 8,
                    message: { content: "" },
                    model: "qwen3.5:9b",
                    prompt_eval_count: 20,
                  })}\n`,
                ),
              );
              controller.close();
            },
          }),
        );
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

  // 1. reasoning_effort: "high" keeps think: true and does NOT arm the stall abort
  {
    const bodies: Record<string, unknown>[] = [];
    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation: makeExtendedThinkingFetch(bodies),
      thinkingStallTimeoutMs: 25,
    });
    const text = await (
      await ollamaFetch(URL_V1, {
        body: JSON.stringify({
          messages: [
            { content: "Why is this Python loop slow?", role: "user" },
          ],
          model: "qwen3.5:9b",
          reasoning_effort: "high",
          stream: true,
        }),
        method: "POST",
      })
    ).text();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]?.["think"], true);
    assert.match(text, /"reasoning":"Tracing Python loop\.\.\. "/u);
    assert.match(text, /"content":"Use ''\.join\(parts\)\."/u);
  }

  // 2. thinkingStallTimeoutMs: 0 disables stall abort cleanly
  {
    const bodies: Record<string, unknown>[] = [];
    const ollamaFetch = createOllamaChatFetch({
      contextTokensFor: () => 16_384,
      fetchImplementation: makeExtendedThinkingFetch(bodies),
      thinkingStallTimeoutMs: 0,
    });
    const text = await (
      await ollamaFetch(URL_V1, {
        body: JSON.stringify({
          messages: [
            { content: "Why is this Python loop slow?", role: "user" },
          ],
          model: "qwen3.5:9b",
          stream: true,
        }),
        method: "POST",
      })
    ).text();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]?.["think"], undefined);
    assert.match(text, /"reasoning":"Tracing Python loop\.\.\. "/u);
    assert.match(text, /"content":"Use ''\.join\(parts\)\."/u);
  }

  // 3. Invalid thinkingStallTimeoutMs throws TypeError
  for (const invalid of [-1, Number.NaN, 12.5, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        createOllamaChatFetch({
          contextTokensFor: () => 16_384,
          thinkingStallTimeoutMs: invalid,
        }),
      TypeError,
    );
  }
});
