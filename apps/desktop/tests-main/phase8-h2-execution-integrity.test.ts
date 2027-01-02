import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateChatStartRequest } from "@teyrin/companion-protocol";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelRequest,
} from "@teyrin/contracts";
import type { DocumentWorkerGuestRunner } from "@teyrin/document-worker";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import {
  createBoundedProviderAdapter,
  type discoverOllamaModels,
  type OllamaModelCapabilities,
} from "@teyrin/model-fabric";
import { unzipSync } from "fflate";

import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import { createCompanionRuntimeBridge } from "../src/main/companion-bridge.js";
import type {
  CodeSandboxV1,
  SandboxResultV1,
} from "../src/main/code-sandbox.js";
import {
  applyHouseAnswerStyleAndLocalMemoryGuard,
  isMemoryRelevantToPrompt,
} from "../src/main/founder-runtime-helpers.js";
import {
  applyTwoLaneAutoRouting,
  isLowerTrustCloudModelOrProvider,
} from "../src/main/founder-runtime-routing-helpers.js";
import {
  FounderDesktopRuntime,
  type FounderChatInput,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const scope = {
  tenantId: "tenant_p8_h2",
  userId: "user_p8_h2",
  workspaceId: "workspace_p8_h2",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T09:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p8_h2",
  expiresAt: "2099-12-01T09:00:00.000Z",
  processInstanceId: "process_p8_h2",
  scope,
  sessionId: "session_p8_h2",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

test("a desktop restart returns a companion chat receipt without preparing another run", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-companion-receipt-"));
  const openRuntime = () =>
    FounderDesktopRuntime.create(
      userDataDir,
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
  let runtime: FounderDesktopRuntime | undefined;
  let prepared = 0;
  const createBridge = (active: FounderDesktopRuntime) =>
    createCompanionRuntimeBridge({
      approvalBroker: new ApprovalBrokerV1(),
      getFounderRuntime: () => active,
      getScheduledTaskRuntime: () => {
        throw new Error("Unused scheduled runtime");
      },
      getWorkspaceRuntime: () => {
        throw new Error("Unused workspace runtime");
      },
      cancelChat: () => false,
      selectProject: async () => undefined,
      startChat: async (request, _device, receipt) =>
        active.prepareChatExecution(
          {
            conversationId: `conv_companion_${++prepared}`,
            privacyMode: request.privacyMode ?? "standard",
            prompt: request.prompt,
          },
          receipt,
        ),
    });
  const request = validateChatStartRequest({
    clientMessageId: "out_restart",
    prompt: "Accept once",
  });
  const phone = { deviceId: "phone_a" };
  try {
    runtime = await openRuntime();
    const first = await createBridge(runtime).startChat(request, phone);
    runtime.close();
    runtime = undefined;

    runtime = await openRuntime();
    const restarted = createBridge(runtime);
    assert.deepEqual(await restarted.startChat(request, phone), {
      ...first,
      runActive: false,
    });
    await assert.rejects(
      restarted.startChat({ ...request, prompt: "Changed" }, phone),
      /already used/u,
    );
    assert.equal(prepared, 1);
    assert.notEqual(
      (await restarted.startChat(request, { deviceId: "phone_b" })).runId,
      first.runId,
    );
    const conversation = await runtime.getConversation(first.conversationId);
    assert.equal(
      conversation.messages.filter((message) => message.role === "user").length,
      1,
    );
  } finally {
    runtime?.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  readonly body: {
    readonly messages?: readonly {
      readonly content?: unknown;
      readonly role?: string;
    }[];
    readonly model?: string;
    readonly tools?: readonly {
      readonly function?: { readonly name?: string };
    }[];
  };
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

function createFakeSandbox(
  onRun?: (script: string) => Partial<SandboxResultV1>,
): CodeSandboxV1 {
  return {
    importFolder: async () => undefined,
    removeWorkspace: async () => undefined,
    async run(_workspaceId, script): Promise<SandboxResultV1> {
      return {
        exitCode: 0,
        output: "",
        timedOut: false,
        truncated: false,
        ...onRun?.(script),
      };
    },
    workspacePath: (id) => `/home/teyrin-code/workspaces/${id}`,
  };
}

async function createH2Harness(options: {
  readonly documentWorkerGuest?: DocumentWorkerGuestRunner;
  readonly initGit?: boolean;
  readonly localFolderHome?: string;
  readonly localMemoryInfo?: () => {
    readonly freeBytes: number;
    readonly totalBytes: number;
  };
  readonly ollamaCapabilities?: Readonly<
    Record<string, OllamaModelCapabilities>
  >;
  readonly ollamaModels?: Awaited<ReturnType<typeof discoverOllamaModels>>;
  readonly onSandboxRun?: (script: string) => Partial<SandboxResultV1>;
  readonly respond: (call: RecordedCall, callIndex: number) => Response;
}) {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-h2-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-h2-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "h2-sample",
      private: true,
      scripts: { test: "node --test" },
    }),
    "utf8",
  );
  writeFileSync(
    join(repoDir, "src", "math.ts"),
    "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    "utf8",
  );
  if (options.initGit) {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
  }

  const calls: RecordedCall[] = [];
  const probedModels: string[] = [];

  const runtime = await FounderDesktopRuntime.create(
    userDataDir,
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
            ) as RecordedCall["body"];
            const call: RecordedCall = { body, url };
            const index = calls.length;
            calls.push(call);
            return options.respond(call, index);
          },
          policy,
        }),
      createCodeSandbox: () => createFakeSandbox(options.onSandboxRun),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => options.ollamaModels ?? [],
      ...(options.documentWorkerGuest
        ? { documentWorkerGuest: options.documentWorkerGuest }
        : {}),
      encryption: testEncryption,
      grantedProjectRoot: repoDir,
      ...(options.localFolderHome
        ? { localFolderHome: options.localFolderHome }
        : {}),
      ...(options.localMemoryInfo
        ? { localMemoryInfo: options.localMemoryInfo }
        : {}),
      probeOllamaModelCapabilities: async (model) => {
        probedModels.push(model);
        return (
          options.ollamaCapabilities?.[model] ?? {
            capabilities: [],
            hasToolsTemplate: false,
            supportsNativeTools: false,
          }
        );
      },
    },
  );

  await runtime.configureProvider("openai", "sk-test-openai-h2-1234567890");
  await runtime.setConfidentialCloudAccess({
    allowed: true,
    providerId: "openai",
  });
  runtime.setAutomaticMemoryPreference("off");
  await runtime.openCodeFolder(repoDir);

  return {
    calls,
    probedModels,
    repoDir,
    runtime,
    cleanup() {
      runtime.close();
      rmSync(userDataDir, { force: true, recursive: true });
      rmSync(repoDir, { force: true, recursive: true });
    },
  };
}

async function collectChat(
  runtime: FounderDesktopRuntime,
  chat: FounderChatInput,
  options?: { readonly durableExecution?: boolean },
): Promise<{
  readonly completed?: FounderChatStreamEventV1;
  readonly events: readonly FounderChatStreamEventV1[];
  readonly text: string;
}> {
  const execution = options?.durableExecution
    ? runtime.prepareChatExecution(chat)
    : undefined;
  const events: FounderChatStreamEventV1[] = [];
  let text = "";
  for await (const event of runtime.streamChat(chat, undefined, {
    approveWrite: async () => ({ alwaysAllow: false, approved: true }),
    ...(execution ? { execution } : {}),
  })) {
    events.push(event);
    if (event.type === "chat.response_reset") {
      text = "";
    } else if (event.type === "chat.delta") {
      text += event.content;
    }
  }
  const completed = events.find((event) => event.type === "chat.completed");
  return { completed, events, text };
}

test("(a) zero-edit coding Fix turn triggers Stop hook retries, marks verificationStatus incomplete, appends notice, and feeds failure into scorecard", async () => {
  const harness = await createH2Harness({
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "gpt-5.2",
        "Everything looks fixed already.",
      ),
  });
  try {
    const result = await collectChat(harness.runtime, {
      chatMode: "build",
      conversationId: "conv_h2_zero_edit",
      prompt: "Fix the bug in src/math.ts",
      routeId: "openai",
    });

    // 1 initial attempt + 2 Stop hook continuation retries = 3 provider calls
    assert.equal(harness.calls.length, 3);
    assert.ok(result.completed);
    assert.equal(result.completed.type, "chat.completed");
    if (result.completed.type === "chat.completed") {
      // The finished reply carries the whole run's usage (3 calls x 48/12),
      // so its footer shows tokens at once, not only after a reload.
      assert.equal(result.completed.usage?.promptTokens, 144);
      assert.equal(result.completed.usage?.completionTokens, 36);
      assert.ok(result.completed.usage?.model);
      assert.equal(result.completed.verificationStatus, "incomplete");
      assert.match(
        result.completed.verificationReason ?? "",
        /no files were changed\. .*choose a stronger model/u,
      );
    }
    assert.match(result.text, /\[Verification incomplete:/u);

    const scorecard = harness.runtime.getModelScorecard();
    const row = scorecard.find((entry) => entry.providerId === "openai");
    assert.ok(row, "scorecard row must exist");
    assert.equal(row.requests, 1);
    assert.equal(row.reliabilityPct, 0);
  } finally {
    harness.cleanup();
  }
});

test("(b) edited coding turn without post-edit test triggers needs_verification, while edited + passing code.test completes cleanly", async () => {
  // 1. Edited without post-edit test/diagnostics -> needs_verification
  const unverifiedHarness = await createH2Harness({
    respond: (call, index) => {
      const model = call.body.model ?? "gpt-5.2";
      if (index === 0) {
        return toolCallReplyResponse(model, "call_replace_1", "code__replace", {
          new_string: "return a + b;",
          old_string: "return a - b;",
          path: "src/math.ts",
        });
      }
      return textReplyResponse(
        model,
        "Updated src/math.ts without running tests.",
      );
    },
  });
  try {
    const res = await collectChat(unverifiedHarness.runtime, {
      chatMode: "build",
      conversationId: "conv_h2_unverified_edit",
      prompt: "Fix add() in src/math.ts",
      routeId: "openai",
    });

    // Round 1 tool call + Round 2 initial stop + 2 Stop hook continuations = 4 calls
    assert.equal(unverifiedHarness.calls.length, 4);
    assert.equal(
      readFileSync(
        join(unverifiedHarness.repoDir, "src", "math.ts"),
        "utf8",
      ).includes("return a + b;"),
      true,
    );
    assert.ok(res.completed);
    if (res.completed.type === "chat.completed") {
      assert.equal(res.completed.verificationStatus, "needs_verification");
      assert.match(
        res.completed.verificationReason ?? "",
        /no check has passed since the last edit/u,
      );
    }
    assert.match(res.text, /\[Needs verification:/u);

    const scorecard = unverifiedHarness.runtime.getModelScorecard();
    const row = scorecard.find((entry) => entry.providerId === "openai");
    assert.ok(row);
    assert.equal(row.requests, 1);
    assert.equal(row.reliabilityPct, 0);
  } finally {
    unverifiedHarness.cleanup();
  }

  // 2. Edited + passing code.test -> clean verified completion
  const verifiedHarness = await createH2Harness({
    initGit: true,
    onSandboxRun: (script) => {
      if (script.includes("node --test")) {
        return { exitCode: 0, output: "1 test passed\n" };
      }
      return { exitCode: 0, output: "" };
    },
    respond: (call, index) => {
      const model = call.body.model ?? "gpt-5.2";
      if (index === 0) {
        return toolCallReplyResponse(model, "call_replace_2", "code__replace", {
          new_string: "return a + b;",
          old_string: "return a - b;",
          path: "src/math.ts",
        });
      }
      if (index === 1) {
        return toolCallReplyResponse(model, "call_test_2", "code__test", {
          command: "node --test",
        });
      }
      return textReplyResponse(
        model,
        "Fixed add() in src/math.ts and tests passed.",
      );
    },
  });
  try {
    const res = await collectChat(verifiedHarness.runtime, {
      chatMode: "build",
      conversationId: "conv_h2_verified_edit",
      prompt: "Fix add() in src/math.ts",
      routeId: "openai",
    });

    assert.equal(verifiedHarness.calls.length, 3);
    assert.ok(res.completed);
    if (res.completed.type === "chat.completed") {
      assert.equal(res.completed.verificationStatus, undefined);
      assert.equal(res.completed.verificationReason, undefined);
    }
    assert.doesNotMatch(
      res.text,
      /\[Verification incomplete:|\[Needs verification:/u,
    );

    const scorecard = verifiedHarness.runtime.getModelScorecard();
    const row = scorecard.find((entry) => entry.providerId === "openai");
    assert.ok(row);
    assert.equal(row.requests, 1);
    assert.equal(row.reliabilityPct, 100);
  } finally {
    verifiedHarness.cleanup();
  }
});

test("the configured Ollama loopback server supplies both inventory and the chat endpoint", async () => {
  const profile = mkdtempSync(join(tmpdir(), "teyrin-alternate-ollama-"));
  const previousHost = process.env["OLLAMA_HOST"];
  const server = createServer((request, response) => {
    if (request.url !== "/api/tags") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        models: [
          {
            digest: "sha256:local-fixture",
            modified_at: "2026-12-01T00:00:00Z",
            name: "alternate-ollama-fixture:latest",
            size: 1_024,
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  process.env["OLLAMA_HOST"] = origin;
  try {
    const runtime = await FounderDesktopRuntime.create(
      profile,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        encryption: testEncryption,
      },
    );
    try {
      const state = await runtime.getProviderState();
      const ollama = state.profiles.find((entry) => entry.id === "ollama");
      assert.equal(ollama?.model, "alternate-ollama-fixture:latest");
      assert.equal(ollama.endpoint, `${origin}/v1/chat/completions`);
    } finally {
      runtime.close();
    }
  } finally {
    if (previousHost === undefined) delete process.env["OLLAMA_HOST"];
    else process.env["OLLAMA_HOST"] = previousHost;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(profile, { recursive: true, force: true });
  }
});

test("(c) Inspect/read-only ask and plan turns complete cleanly with zero edits and read-only tools", async () => {
  const harness = await createH2Harness({
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "gpt-5.2",
        "Analysis complete: add() currently subtracts instead of adding.",
      ),
  });
  try {
    for (const chatMode of ["ask", "plan"] as const) {
      const callsBefore = harness.calls.length;
      const companionRequest = validateChatStartRequest({
        chatMode,
        conversationId: `conv_h2_${chatMode}`,
        prompt: "Fix the bug in src/math.ts",
        routeId: "openai",
      });
      const res = await collectChat(harness.runtime, {
        chatMode: companionRequest.chatMode,
        conversationId: companionRequest.conversationId,
        prompt: companionRequest.prompt,
        routeId: "openai",
      });

      assert.equal(harness.calls.length - callsBefore, 1);
      const offeredNames = (harness.calls.at(-1)?.body.tools ?? []).map(
        (tool) => tool.function?.name ?? "",
      );
      assert.equal(offeredNames.includes("code__read"), chatMode === "plan");
      assert.equal(offeredNames.includes("code__replace"), false);
      assert.equal(offeredNames.includes("code__edit"), false);
      assert.equal(offeredNames.includes("code__test"), false);
      assert.equal(offeredNames.includes("code__run"), false);
      assert.ok(res.completed);
      if (res.completed.type === "chat.completed") {
        assert.equal(res.completed.verificationStatus, undefined);
      }
      assert.doesNotMatch(
        res.text,
        /\[Verification incomplete:|\[Needs verification:/u,
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("(d) adaptive tool profiles trim coding schemas cleanly while preserving non-coding full schemas, and Ollama /api/show routes native vs compatibility models cleanly", async () => {
  const harness = await createH2Harness({
    ollamaCapabilities: {
      "custom-coder:latest": {
        capabilities: ["completion", "tools"],
        family: "qwen3",
        hasToolsTemplate: true,
        supportsNativeTools: true,
      },
      "llama2:7b": {
        capabilities: ["completion"],
        family: "llama",
        hasToolsTemplate: false,
        supportsNativeTools: false,
      },
    },
    ollamaModels: [
      {
        digest: "sha256:custom-coder",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        name: "custom-coder:latest",
        sizeBytes: 4_000_000_000,
      },
      {
        digest: "sha256:llama2",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        name: "llama2:7b",
        sizeBytes: 3_500_000_000,
      },
    ],
    respond: (call) => {
      const model = call.body.model ?? "gpt-5.2";
      if (model === "custom-coder:latest") {
        const hasToolResult = (call.body.messages ?? []).some(
          (m) => m.role === "tool",
        );
        if (!hasToolResult) {
          return toolCallReplyResponse(
            model,
            "call_ollama_native_1",
            "code.read",
            { path: "src/math.ts" },
          );
        }
        return textReplyResponse(
          model,
          "Native Ollama tool call read src/math.ts.",
        );
      }
      if (model === "llama2:7b") {
        // Non-tool-capable Ollama model uses the nonce-tagged text bridge.
        const firstUserContent = String(
          (call.body.messages?.[0]?.content as string | undefined) ?? "",
        );
        const nonceMatch = /<teyrin_tool_call_([a-f0-9]{8})>/u.exec(
          firstUserContent,
        );
        const sawToolOutput = firstUserContent.includes("Tool:\n");
        if (nonceMatch && !sawToolOutput) {
          const nonce = nonceMatch[1]!;
          return textReplyResponse(
            model,
            `<teyrin_tool_call_${nonce}>\n{"name":"code.read","arguments":{"path":"src/math.ts"}}\n</teyrin_tool_call_${nonce}>`,
          );
        }
        return textReplyResponse(
          model,
          "Compatibility Ollama bridge read src/math.ts.",
        );
      }
      return textReplyResponse(model, "Completed.");
    },
  });

  try {
    // 1. Active coding session trims non-coding bloat while keeping core coding tools
    await collectChat(harness.runtime, {
      chatMode: "build",
      conversationId: "conv_h2_profile_coding",
      prompt: "Review src/math.ts",
      routeId: "openai",
    });
    const codingToolNames = (harness.calls.at(-1)?.body.tools ?? []).map(
      (tool) => tool.function?.name ?? "",
    );
    assert.ok(codingToolNames.includes("skills__load"));
    assert.ok(codingToolNames.includes("code__read"));
    assert.equal(codingToolNames.includes("documents__create"), false);
    assert.equal(codingToolNames.includes("browser__open"), false);
    const offeredReadTool = harness.calls
      .at(-1)
      ?.body.tools?.find((tool) => tool.function?.name === "code__read");
    assert.equal(JSON.stringify(offeredReadTool).includes('"project"'), false);

    // 2. Non-coding cloud request gets full profile (including weather & documents)
    await collectChat(harness.runtime, {
      chatMode: "build",
      codeWorkspaceId: null,
      conversationId: "conv_h2_profile_full",
      prompt: "Check the weather forecast for Leeds and summarize my notes.",
      routeId: "openai",
    });
    const fullToolNames = (harness.calls.at(-1)?.body.tools ?? []).map(
      (tool) => tool.function?.name ?? "",
    );
    assert.ok(fullToolNames.includes("weather__forecast"));
    assert.ok(fullToolNames.includes("documents__create"));

    // 3. Capable Ollama model probes /api/show and uses native structured `tools`
    const nativeCallStart = harness.calls.length;
    const nativeRes = await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_h2_ollama_native",
      intent: "work",
      modelId: "custom-coder:latest",
      prompt: "Inspect src/math.ts",
      routeId: "ollama",
    });
    assert.ok(harness.probedModels.includes("custom-coder:latest"));
    assert.ok(
      (harness.calls[nativeCallStart]?.body.tools?.length ?? 0) > 0,
      "Capable Ollama model must receive native structured tool definitions",
    );
    assert.match(nativeRes.text, /Native Ollama tool call read src\/math\.ts/u);

    // 4. Non-tool-capable Ollama model probes /api/show and omits JSON `tools` while running nonce text bridge cleanly
    const compatCallStart = harness.calls.length;
    const compatRes = await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_h2_ollama_compat",
      intent: "work",
      modelId: "llama2:7b",
      prompt: "Inspect src/math.ts",
      routeId: "ollama",
    });
    assert.ok(harness.probedModels.includes("llama2:7b"));
    assert.equal(
      harness.calls[compatCallStart]?.body.tools,
      undefined,
      "Non-tool-capable Ollama model must NOT receive JSON tools payload",
    );
    assert.match(
      compatRes.text,
      /Compatibility Ollama bridge read src\/math\.ts/u,
    );
  } finally {
    harness.cleanup();
  }
});

test("(e) Ollama native and compatibility routes succeed deterministically under simulated warn (8K) and critical (4K) RAM pressure", async () => {
  const GB = 1024 * 1024 * 1024;
  for (const scenario of [
    { freeGb: 2.2, label: "warn", totalGb: 16 },
    { freeGb: 0.7, label: "critical", totalGb: 16 },
  ]) {
    const harness = await createH2Harness({
      localMemoryInfo: () => ({
        freeBytes: Math.floor(scenario.freeGb * GB),
        totalBytes: scenario.totalGb * GB,
      }),
      ollamaCapabilities: {
        "custom-coder:latest": {
          capabilities: ["completion", "tools"],
          family: "qwen3",
          hasToolsTemplate: true,
          supportsNativeTools: true,
        },
        "llama2:7b": {
          capabilities: ["completion"],
          family: "llama",
          hasToolsTemplate: false,
          supportsNativeTools: false,
        },
      },
      ollamaModels: [
        {
          digest: "sha256:custom-coder",
          modifiedAt: "2026-12-01T00:00:00.000Z",
          name: "custom-coder:latest",
          sizeBytes: 4_000_000_000,
        },
        {
          digest: "sha256:llama2",
          modifiedAt: "2026-12-01T00:00:00.000Z",
          name: "llama2:7b",
          sizeBytes: 3_500_000_000,
        },
      ],
      respond: (call) =>
        textReplyResponse(
          call.body.model ?? "custom-coder:latest",
          `Handled cleanly under ${scenario.label} RAM pressure.`,
        ),
    });

    try {
      const snapshot = harness.runtime.getLocalResourceStatus();
      assert.equal(snapshot.pressureLevel, scenario.label);

      const nativeConv = `conv_h2_pressure_native_${scenario.label}`;
      // Seed prior bulky turns to force trimming under tight pressure windows.
      await collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: nativeConv,
        modelId: "custom-coder:latest",
        prompt: `Earlier context turn: ${"architecture notes ".repeat(200)}`,
        routeId: "ollama",
      });
      const nativeFollowUp = await collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: nativeConv,
        modelId: "custom-coder:latest",
        prompt: "Inspect src/math.ts and report the latest finding.",
        routeId: "ollama",
      });
      assert.match(
        nativeFollowUp.text,
        new RegExp(`Handled cleanly under ${scenario.label}`, "u"),
      );
      const lastNativeCall = harness.calls.at(-1)!;
      const lastNativePayload = JSON.stringify(lastNativeCall.body.messages);
      assert.match(
        lastNativePayload,
        /Inspect src\/math\.ts and report the latest finding/u,
        "Latest user prompt must always be preserved after local context trimming",
      );

      const compatRes = await collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: `conv_h2_pressure_compat_${scenario.label}`,
        modelId: "llama2:7b",
        prompt: "Inspect src/math.ts under tight RAM.",
        routeId: "ollama",
      });
      assert.match(
        compatRes.text,
        new RegExp(`Handled cleanly under ${scenario.label}`, "u"),
      );
    } finally {
      harness.cleanup();
    }
  }
});

test("(f) Phase R2 #1: Chat (ask) mode exposes documents.create/edit with explicit Office-allowed system prompt while blocking host code/git writes", async () => {
  const harness = await createH2Harness({
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "gpt-5.2",
        "Here is your PowerPoint deck outline.",
      ),
  });
  try {
    // 1. Fresh Chat (ask) turn asking for a PowerPoint deck
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_r2_ask_deck_fresh",
      prompt: "Create a 4-slide PowerPoint deck for a small artisan bakery",
      routeId: "openai",
    });
    const freshCall = harness.calls.at(-1)!;
    const freshToolNames = (freshCall.body.tools ?? []).map(
      (entry) => entry.function?.name ?? "",
    );
    assert.ok(
      freshToolNames.includes("documents__create"),
      "Chat (ask) mode must expose documents.create on fresh deck request",
    );
    assert.ok(
      freshToolNames.includes("documents__edit"),
      "Chat (ask) mode must expose documents.edit on fresh deck request",
    );
    assert.equal(freshToolNames.includes("code__replace"), false);
    assert.equal(freshToolNames.includes("code__edit"), false);
    assert.equal(freshToolNames.includes("code__delete"), false);
    assert.equal(freshToolNames.includes("code__run"), false);
    assert.equal(freshToolNames.includes("git__push"), false);

    const freshSystemText = (freshCall.body.messages ?? [])
      .filter((msg) => msg.role === "system")
      .map((msg) => String(msg.content ?? ""))
      .join("\n");
    assert.match(freshSystemText, /documents\.create/u);
    assert.match(freshSystemText, /IS allowed in Chat mode/u);
    assert.match(freshSystemText, /Build or Orchestrate/u);

    // 2. Follow-up Chat (ask) turn: "Turn that into a 5-slide PowerPoint deck"
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_r2_ask_deck_followup",
      prompt: "Compare Roth IRA vs Traditional IRA.",
      routeId: "openai",
    });
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_r2_ask_deck_followup",
      prompt: "Turn that into a 5-slide PowerPoint deck",
      routeId: "openai",
    });
    const followUpTools = (harness.calls.at(-1)?.body.tools ?? []).map(
      (entry) => entry.function?.name ?? "",
    );
    assert.ok(
      followUpTools.includes("documents__create"),
      "Chat (ask) mode must keep documents.create on follow-up deck request",
    );
    assert.ok(followUpTools.includes("documents__edit"));
    assert.equal(followUpTools.includes("code__replace"), false);
    assert.equal(followUpTools.includes("code__run"), false);
    assert.equal(followUpTools.includes("git__push"), false);
  } finally {
    harness.cleanup();
  }
});

test("(g) Phase R2 #4: stricter memory relevance blocks unrelated FieldRadar/Outlook/hobbies/savings on IRA, bakery deck, and BoE rate prompts while allowing UK residency on tax/ISA & style preferences", async () => {
  const unrelatedMemories = [
    {
      category: "open_item",
      naturalLanguage: "You are planning to launch FieldRadar next quarter.",
      pinned: true,
      predicate: "user.work.ongoing_goal",
    },
    {
      category: "fact",
      naturalLanguage: "You use Microsoft Outlook for work email and calendar.",
      pinned: true,
      predicate: "user.context.note",
    },
    {
      category: "preference",
      naturalLanguage:
        "Your hobbies are cycling, photography, and woodworking.",
      pinned: true,
      predicate: "user.preference.interest",
    },
    {
      category: "fact",
      naturalLanguage:
        "You have £35,000 in easy-access savings in a bank account.",
      pinned: true,
      predicate: "user.context.note",
    },
    {
      category: "open_item",
      naturalLanguage: "You are saving for a house deposit.",
      pinned: true,
      predicate: "user.work.ongoing_goal",
    },
  ] as const;

  const unrelatedPrompts = [
    "Compare Roth IRA vs Traditional IRA and explain the contribution limits.",
    "Create a 4-slide PowerPoint deck for a small bakery business.",
    "What is the current Bank of England interest rate?",
  ];

  for (const prompt of unrelatedPrompts) {
    for (const mem of unrelatedMemories) {
      assert.equal(
        isMemoryRelevantToPrompt(prompt, mem),
        false,
        `Unrelated memory "${mem.naturalLanguage}" must NOT match "${prompt}"`,
      );
    }
  }

  // Genuinely relevant memories MUST pass:
  assert.equal(
    isMemoryRelevantToPrompt(
      "What is the UK ISA allowance for this tax year?",
      {
        category: "fact",
        naturalLanguage: "You live in Harrogate, UK.",
        pinned: true,
        predicate: "user.profile.region",
      },
    ),
    true,
    "UK residency memory must pass on a UK tax/ISA question",
  );
  assert.equal(
    isMemoryRelevantToPrompt(
      "What is the current Bank of England interest rate?",
      {
        category: "preference",
        naturalLanguage: "Always reply in concise UK English.",
        pinned: true,
        predicate: "user.preference.language",
      },
    ),
    true,
    "Tiny universal communication-style preference may apply broadly",
  );
  assert.equal(
    isMemoryRelevantToPrompt("Update the FieldRadar launch roadmap", {
      category: "open_item",
      naturalLanguage: "You are planning to launch FieldRadar next quarter.",
      pinned: true,
      predicate: "user.work.ongoing_goal",
    }),
    true,
    "Exact project entity match must pass",
  );

  // End-to-end runtime check: none of the unrelated pinned memories leak onto
  // IRA, bakery deck, or Bank of England rate turns, and system guidance
  // forbids invented personal financial/savings advice.
  const harness = await createH2Harness({
    respond: (call) =>
      textReplyResponse(call.body.model ?? "gpt-5.2", "Concise answer."),
  });
  try {
    harness.runtime.remember({
      pinned: true,
      text: "You are planning to launch FieldRadar next quarter.",
    });
    harness.runtime.remember({
      pinned: true,
      text: "You use Microsoft Outlook for work email.",
    });
    harness.runtime.remember({
      category: "preference",
      pinned: true,
      text: "Your hobbies are cycling, photography, and woodworking.",
    });
    harness.runtime.remember({
      pinned: true,
      text: "You have £35,000 in easy-access savings in a bank account.",
    });
    harness.runtime.remember({
      pinned: true,
      text: "You live in Harrogate, UK.",
    });
    harness.runtime.remember({
      category: "preference",
      pinned: true,
      text: "Always reply in concise UK English.",
    });
    harness.runtime.remember({
      localOnly: true,
      text: "My local-only safe code is 9988.",
    });

    for (const [idx, prompt] of unrelatedPrompts.entries()) {
      await collectChat(harness.runtime, {
        chatMode: "ask",
        conversationId: `conv_r2_mem_gate_${idx}`,
        prompt,
        routeId: "openai",
      });
      const lastCall = harness.calls.at(-1)!;
      const payload = JSON.stringify(lastCall.body.messages ?? []);
      assert.equal(payload.includes("concise UK English"), true, prompt);
      assert.equal(
        payload.includes("9988"),
        false,
        "localOnly memory must never reach a cloud provider",
      );
      assert.match(payload, /use only what genuinely matters/iu);
      assert.match(
        payload,
        /do not mention personal facts on general knowledge questions/iu,
      );
      assert.match(payload, /NEVER invent personal financial/u);
    }

    // Positive control: UK ISA tax prompt keeps UK residency and still blocks localOnly.
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_r2_mem_gate_isa",
      prompt: "What is the UK ISA allowance for this tax year?",
      routeId: "openai",
    });
    const isaPayload = JSON.stringify(
      harness.calls.at(-1)?.body.messages ?? [],
    );
    assert.equal(
      isaPayload.includes("Harrogate"),
      true,
      "UK residency memory must be injected on UK ISA/tax question",
    );
    assert.equal(isaPayload.includes("9988"), false);

    // Incognito chats MUST exclude all saved memories.
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "incog_r2_mem_gate",
      privacyMode: "incognito",
      prompt: "What is the UK ISA allowance for this tax year?",
      routeId: "openai",
    });
    const incogPayload = JSON.stringify(
      harness.calls.at(-1)?.body.messages ?? [],
    );
    assert.equal(incogPayload.includes("FieldRadar"), false);
    assert.equal(incogPayload.includes("Harrogate"), false);
    assert.equal(incogPayload.includes("concise UK English"), false);
    assert.equal(incogPayload.includes("9988"), false);
  } finally {
    harness.cleanup();
  }
});

test("(h) Phase R2 #5: provider privacy helper ranks trusted fast APIs ahead of DeepSeek and withholds personal memories on lower-trust cloud models", async () => {
  // 1. Trust classification checks
  assert.equal(
    isLowerTrustCloudModelOrProvider("deepseek", "deepseek-v4-flash"),
    true,
  );
  assert.equal(isLowerTrustCloudModelOrProvider("alibaba", "qwen3-max"), true);
  assert.equal(
    isLowerTrustCloudModelOrProvider(
      "openrouter",
      "deepseek/deepseek-v4-flash",
    ),
    true,
  );
  assert.equal(
    isLowerTrustCloudModelOrProvider(
      "openrouter",
      "deepseek/deepseek-v4-flash",
      { zeroRetention: true },
    ),
    false,
    "Explicit ZDR route is trusted",
  );
  assert.equal(
    isLowerTrustCloudModelOrProvider("ollama", "deepseek-r1:32b", {
      isLocal: true,
    }),
    false,
    "Local Ollama model is always trusted",
  );
  assert.equal(
    isLowerTrustCloudModelOrProvider("google", "gemini-2.5-flash"),
    false,
  );
  assert.equal(
    isLowerTrustCloudModelOrProvider("anthropic", "claude-3-5-haiku-latest"),
    false,
  );
  assert.equal(
    isLowerTrustCloudModelOrProvider("openai", "gpt-4.1-mini"),
    false,
  );

  // 2. Balanced fast-lane prefers Gemini Flash / Claude Haiku / GPT mini AHEAD of DeepSeek
  const reordered = applyTwoLaneAutoRouting(
    [
      {
        completionPerMillionTokens: 0.28,
        model: "deepseek-v4-flash",
        promptPerMillionTokens: 0.14,
        providerId: "deepseek",
        tier: "fast",
      },
      {
        completionPerMillionTokens: 0.6,
        model: "gemini-2.5-flash",
        promptPerMillionTokens: 0.15,
        providerId: "google",
        tier: "fast",
      },
      {
        completionPerMillionTokens: 1.6,
        model: "gpt-4.1-mini",
        promptPerMillionTokens: 0.4,
        providerId: "openai",
        tier: "fast",
      },
    ],
    {
      heavyWorkflow: false,
      mode: "balanced",
      taskKind: "quick",
    },
  );
  assert.deepEqual(
    reordered.map((entry) => `${entry.providerId}:${entry.model}`),
    [
      "google:gemini-2.5-flash",
      "openai:gpt-4.1-mini",
      "deepseek:deepseek-v4-flash",
    ],
  );

  // 3. Request guard strips memory messages for lower-trust cloud unless explicitly allowed/ZDR/local
  const baseRequest: ModelRequest = {
    contractVersion: "2026-08-30",
    id: "req_trust_guard",
    messages: [
      {
        content: [{ text: "System prompt.", type: "text" }],
        id: "sys_1",
        role: "system",
        sourceTrust: "system",
      },
      {
        content: [{ text: "You live in Harrogate, UK.", type: "text" }],
        id: "memory_profile_abc123",
        role: "user",
        sourceTrust: "external",
      },
      {
        content: [{ text: "What is the UK ISA allowance?", type: "text" }],
        id: "user_1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "deepseek-v4-flash",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      minContextTokens: 1,
    },
    role: "reasoner",
    taskId: "task_trust_guard",
  };

  const deepseekGuarded = applyHouseAnswerStyleAndLocalMemoryGuard(
    baseRequest,
    {
      isLocalProvider: false,
      localOnlyTexts: new Set(),
      providerId: "deepseek",
    },
  );
  assert.equal(
    deepseekGuarded.messages.some((m) => m.id.startsWith("memory_")),
    false,
    "Personal memories must be stripped by default on DeepSeek cloud",
  );

  const deepseekOptIn = applyHouseAnswerStyleAndLocalMemoryGuard(baseRequest, {
    allowLowerTrustMemories: true,
    isLocalProvider: false,
    localOnlyTexts: new Set(),
    providerId: "deepseek",
  });
  assert.equal(
    deepseekOptIn.messages.some((m) => m.id.startsWith("memory_")),
    true,
    "Explicit owner opt-in must allow memories",
  );

  const localOllamaDeepSeek = applyHouseAnswerStyleAndLocalMemoryGuard(
    { ...baseRequest, model: "deepseek-r1:32b" },
    {
      isLocalProvider: true,
      localOnlyTexts: new Set(),
      providerId: "ollama",
    },
  );
  assert.equal(
    localOllamaDeepSeek.messages.some((m) => m.id.startsWith("memory_")),
    true,
    "Local Ollama DeepSeek model must keep personal memories",
  );

  // 4. End-to-end runtime check: DeepSeek withholds personal memories (0 in prompt & 0 memoryUsed)
  const harness = await createH2Harness({
    respond: (call) =>
      textReplyResponse(
        call.body.model ?? "deepseek-v4-flash",
        "UK ISA annual limit is £20,000.",
      ),
  });
  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "sk-test-deepseek-privacy-1234567890",
    );
    harness.runtime.remember({
      pinned: true,
      text: "You live in Harrogate, UK.",
    });
    harness.runtime.remember({
      category: "preference",
      pinned: true,
      text: "Always reply in concise UK English.",
    });

    const deepseekRes = await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_r2_deepseek_privacy",
      prompt: "What is the UK ISA allowance for this tax year?",
      routeId: "deepseek",
    });
    const deepseekPayload = JSON.stringify(
      harness.calls.at(-1)?.body.messages ?? [],
    );
    assert.equal(
      deepseekPayload.includes("Harrogate"),
      false,
      "DeepSeek cloud turn must NOT receive personal memories by default",
    );
    assert.equal(
      deepseekPayload.includes("concise UK English"),
      false,
      "DeepSeek cloud turn must withhold stored memories by default",
    );
    assert.equal(
      deepseekRes.events.some((ev) => ev.type === "chat.memory_used"),
      false,
      "DeepSeek cloud turn must not emit chat.memory_used when memories are withheld",
    );
  } finally {
    harness.cleanup();
  }
});

test("(i) Phase R2 #6: one-time AUTONOMY_GITHUB_WRITES_MIGRATION_V1 strips legacy GitHub writes once and preserves future owner opt-ins across restarts", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-r2-gh-mig-"));
  try {
    // Seed an existing user profile that ALREADY completed Stage H0 migration
    // (notice dismissed) but still has legacy external GitHub write tools saved.
    const key = Buffer.alloc(32, 9);
    const secureDir = join(userDataDir, "secure");
    mkdirSync(secureDir, { recursive: true });
    writeFileSync(
      join(secureDir, "founder-state-key.enc"),
      testEncryption.encryptString(key.toString("base64")),
    );
    const store = new LocalStateStore({
      databasePath: join(secureDir, "founder-state.sqlite"),
      keyProvider: {
        getProfileKey: () => ({ key, keyId: "founder-alpha-v1" }),
      },
      profileId: "founder-alpha",
    });
    const repo = new FounderStateRepository(store, scope);
    repo.saveToolApprovalMigrationNotice({
      dismissed: true,
      migratedAt: "2026-11-01T00:00:00.000Z",
      removedTools: [],
      version: 1,
    });
    repo.saveAlwaysAllowedTools([
      "code.clone",
      "git.fetch",
      "github.create_pull_request",
      "github.create_issue",
      "github.comment",
      "github.comment_issue",
      "github.trigger_workflow",
      "github.create_release",
      "gmail.create_draft",
    ]);
    store.close();

    // First startup after upgrade: strips all 6 legacy external GitHub write tools once.
    const runtime1 = await FounderDesktopRuntime.create(
      userDataDir,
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
    try {
      assert.deepEqual(runtime1.getAlwaysAllowedTools(), [
        "code.clone",
        "git.fetch",
        "gmail.create_draft",
      ]);
      const notice = runtime1.getToolApprovalMigrationNotice();
      assert.ok(notice);
      assert.equal(notice.dismissed, false);
      assert.deepEqual(notice.removedTools, [
        "github.comment",
        "github.comment_issue",
        "github.create_issue",
        "github.create_pull_request",
        "github.create_release",
        "github.trigger_workflow",
      ]);

      // Owner explicitly opts back into github.create_pull_request after migration.
      const updated = runtime1.allowAlwaysTool("github.create_pull_request");
      assert.ok(updated.includes("github.create_pull_request"));
    } finally {
      runtime1.close();
    }

    // Second startup (restart): migration completion flag prevents re-stripping owner's opt-in!
    const runtime2 = await FounderDesktopRuntime.create(
      userDataDir,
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
    try {
      assert.ok(
        runtime2.getAlwaysAllowedTools().includes("github.create_pull_request"),
        "Future explicit owner opt-in to github.create_pull_request must survive restarts",
      );
      assert.equal(
        runtime2.getAlwaysAllowedTools().includes("github.create_issue"),
        false,
      );
    } finally {
      runtime2.close();
    }
  } finally {
    rmSync(userDataDir, { force: true, recursive: true });
  }
});

test("(j) Phase R2 #1 E2E smoke: plain Chat (ask) creates a 3-slide and follow-up 5-slide PowerPoint .pptx artifact cleanly without Ask-mode refusal", async () => {
  let workerCalls = 0;
  const standInGuest: DocumentWorkerGuestRunner = {
    async execute() {
      workerCalls += 1;
      throw new Error("An in-app document does not require the worker.");
    },
  };

  let callStep = 0;
  const harness = await createH2Harness({
    documentWorkerGuest: standInGuest,
    respond: (call) => {
      const model = call.body.model ?? "gpt-5.2";
      callStep += 1;
      // Turn 1, Round 1: model creates a 3-slide deck (title slide + 2 content slides)
      if (callStep === 1) {
        return toolCallReplyResponse(
          model,
          "call_r2_pptx_3slide",
          "documents__create",
          {
            kind: "presentation",
            slides: [
              {
                layout: "title",
                title: "Renewable Energy",
                subtitle: "3-Slide Executive Overview",
              },
              {
                bullets: [
                  "Solar and wind are now the lowest-cost new generation sources.",
                  "Grid-scale battery storage smooths daily intermittency.",
                ],
                title: "Clean Power Momentum",
              },
              {
                bullets: [
                  "Electrification of transport and heating drives demand growth.",
                  "Modern transmission unlocks regional renewable capacity.",
                ],
                title: "Path to Net-Zero Grids",
              },
            ],
            subtitle: "3-Slide Executive Overview",
            title: "Renewable Energy",
          },
        );
      }
      // Turn 1, Round 2: model returns final answer after documents.create succeeds
      if (callStep === 2) {
        return textReplyResponse(
          model,
          "I created your 3-slide PowerPoint deck about renewable energy.",
        );
      }
      // Turn 2, Round 1: follow-up expands to a 5-slide deck (title slide + 4 content slides)
      if (callStep === 3) {
        return toolCallReplyResponse(
          model,
          "call_r2_pptx_5slide",
          "documents__create",
          {
            kind: "presentation",
            slides: [
              {
                layout: "title",
                title: "Renewable Energy",
                subtitle: "5-Slide Executive Overview",
              },
              {
                bullets: ["Solar PV and wind lead global capacity additions."],
                title: "Global Renewable Growth",
              },
              {
                bullets: ["LCOE fell sharply over the past decade."],
                title: "Cost Curve Economics",
              },
              {
                bullets: ["Lithium-iron-phosphate batteries stabilise grids."],
                title: "Energy Storage & Balancing",
              },
              {
                bullets: ["Grid interconnects and policy accelerate adoption."],
                title: "2030 Outlook & Actions",
              },
            ],
            subtitle: "5-Slide Expanded Deck",
            title: "Renewable Energy Expanded",
          },
        );
      }
      // Turn 2, Round 2: final reply
      return textReplyResponse(
        model,
        "I expanded that into a 5-slide PowerPoint deck about renewable energy.",
      );
    },
  });

  try {
    const conversationId = "conv_r2_plain_chat_pptx_e2e";

    // Turn 1: fresh plain-Chat (default chatMode: "ask")
    const turn1 = await collectChat(
      harness.runtime,
      {
        chatMode: "ask",
        conversationId,
        prompt: "Create a 3-slide PowerPoint deck about renewable energy",
        routeId: "openai",
      },
      { durableExecution: true },
    );

    assert.equal(
      harness.calls.length,
      2,
      "Turn 1 should run tool + final round",
    );
    const turn1Tools = (harness.calls[0]?.body.tools ?? []).map(
      (entry) => entry.function?.name ?? "",
    );
    assert.ok(
      turn1Tools.includes("documents__create"),
      "Default Chat (ask) mode must send documents.create to the model",
    );
    assert.equal(turn1Tools.includes("code__write"), false);
    assert.equal(turn1Tools.includes("code__replace"), false);
    assert.equal(turn1Tools.includes("code__edit"), false);
    assert.equal(turn1Tools.includes("code__delete"), false);
    assert.equal(turn1Tools.includes("code__run"), false);
    assert.equal(turn1Tools.includes("git__push"), false);

    assert.doesNotMatch(
      turn1.text,
      /switch out of Ask mode/iu,
      "Plain Chat must not refuse PowerPoint creation with an Ask-mode refusal",
    );
    assert.equal(turn1.completed?.type, "chat.completed");
    const deck1 = harness.runtime
      .listArtifacts()
      .find(
        (artifact) =>
          artifact.format === "pptx" &&
          /Renewable Energy/u.test(artifact.title),
      );
    assert.ok(deck1);
    const deck1Zip = unzipSync(
      harness.runtime.getArtifactDownload({
        artifactId: deck1.artifactId,
        versionId: deck1.versionId,
      }).bytes,
    );
    const deck1Slides = Object.keys(deck1Zip).filter((k) =>
      /^ppt\/slides\/slide\d+\.xml$/u.test(k),
    );
    assert.equal(
      deck1Slides.length,
      3,
      `First .pptx deck should contain 3 slides, got ${deck1Slides.length}`,
    );

    const convAfterTurn1 = harness.runtime
      .getConversations()
      .find((entry) => entry.id === conversationId);
    assert.ok(convAfterTurn1);
    assert.equal(
      convAfterTurn1.runs[0]?.artifacts.some(
        (artifact) =>
          artifact.format === "pptx" &&
          /Renewable Energy/u.test(artifact.title),
      ),
      true,
      "Turn 1 persisted chat run must attach the created .pptx artifact",
    );

    // Turn 2: follow-up expansion in the same plain-Chat (ask) conversation
    const turn2 = await collectChat(
      harness.runtime,
      {
        chatMode: "ask",
        conversationId,
        prompt: "Turn that into a 5-slide PowerPoint deck",
        routeId: "openai",
      },
      { durableExecution: true },
    );

    assert.equal(
      harness.calls.length,
      4,
      "Turn 2 should run tool + final round",
    );
    const turn2Tools = (harness.calls[2]?.body.tools ?? []).map(
      (entry) => entry.function?.name ?? "",
    );
    assert.ok(
      turn2Tools.includes("documents__create"),
      "Follow-up Chat (ask) turn must keep documents.create in tool list",
    );
    assert.equal(turn2Tools.includes("code__write"), false);
    assert.equal(turn2Tools.includes("code__replace"), false);
    assert.equal(turn2Tools.includes("code__edit"), false);
    assert.equal(turn2Tools.includes("code__delete"), false);
    assert.equal(turn2Tools.includes("code__run"), false);
    assert.equal(turn2Tools.includes("git__push"), false);

    assert.doesNotMatch(
      turn2.text,
      /switch out of Ask mode/iu,
      "Follow-up deck expansion must not refuse with Ask-mode refusal",
    );
    assert.equal(turn2.completed?.type, "chat.completed");
    const deck2 = harness.runtime
      .listArtifacts()
      .find(
        (artifact) =>
          artifact.format === "pptx" && /Expanded/u.test(artifact.title),
      );
    assert.ok(deck2);
    const deck2Zip = unzipSync(
      harness.runtime.getArtifactDownload({
        artifactId: deck2.artifactId,
        versionId: deck2.versionId,
      }).bytes,
    );
    const deck2Slides = Object.keys(deck2Zip).filter((k) =>
      /^ppt\/slides\/slide\d+\.xml$/u.test(k),
    );
    assert.equal(
      deck2Slides.length,
      5,
      `Follow-up .pptx deck should contain 5 slides, got ${deck2Slides.length}`,
    );

    const convAfterTurn2 = harness.runtime
      .getConversations()
      .find((entry) => entry.id === conversationId);
    assert.ok(convAfterTurn2);
    assert.equal(
      convAfterTurn2.runs[1]?.artifacts.some(
        (artifact) =>
          artifact.format === "pptx" &&
          /Renewable Energy Expanded/u.test(artifact.title),
      ),
      true,
      "Turn 2 persisted chat run must attach the follow-up 5-slide .pptx artifact",
    );

    assert.equal(workerCalls, 0);

    // Both .pptx artifacts are persisted in the desktop artifact store
    const storedArtifacts = harness.runtime.listArtifacts();
    const pptxArtifacts = storedArtifacts.filter(
      (artifact) =>
        artifact.format === "pptx" && artifact.verification === "passed",
    );
    assert.equal(
      pptxArtifacts.length,
      2,
      "Both 3-slide and 5-slide .pptx artifacts must be stored cleanly",
    );
  } finally {
    harness.cleanup();
  }
});

test("plain Chat offers computer control for 'open notes on this computer and type hello'; Plan mode does not", async () => {
  const harness = await createH2Harness({
    respond: (call) => textReplyResponse(call.body.model ?? "gpt-5.2", "Done."),
  });
  const offered = () =>
    (harness.calls.at(-1)?.body.tools ?? []).map(
      (tool) => tool.function?.name ?? "",
    );
  const supported =
    process.platform === "darwin" || process.platform === "win32";
  try {
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_chat_computer",
      prompt: "open notes on this computer and type hello",
      routeId: "openai",
    });
    const chatTools = offered();
    for (const name of [
      "computer__open_app",
      "computer__type",
      "computer__key",
      "computer__inspect_ui",
    ]) {
      assert.equal(chatTools.includes(name), supported, name);
    }
    // Chat mode still keeps code edits and shell commands out.
    assert.equal(chatTools.includes("code__write"), false);
    assert.equal(chatTools.includes("code__run"), false);

    await collectChat(harness.runtime, {
      chatMode: "plan",
      conversationId: "conv_plan_computer",
      prompt: "open notes on this computer and type hello",
      routeId: "openai",
    });
    assert.equal(offered().includes("computer__open_app"), false);
    assert.equal(offered().includes("computer__type"), false);

    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_chat_plain",
      prompt: "summarise these notes about the budget",
      routeId: "openai",
    });
    assert.equal(offered().includes("computer__open_app"), false);
  } finally {
    harness.cleanup();
  }
});

test("a private chat asked to use the browser says ordinary chats can, and is offered no browser", async () => {
  const harness = await createH2Harness({
    respond: (call) => textReplyResponse(call.body.model ?? "gpt-5.2", "Done."),
  });
  const ask = async (prompt: string, privacyMode?: "incognito") => {
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: `conv_private_browser_${harness.calls.length}`,
      ...(privacyMode ? { privacyMode } : {}),
      prompt,
      routeId: "openai",
    });
    return JSON.stringify(harness.calls.at(-1)?.body ?? {});
  };
  const note = "private chats cannot use the owner's browser";
  try {
    const request =
      "use my Chrome to open https://example.com and click a link";
    const incognito = await ask(request, "incognito");
    assert.ok(incognito.includes(note));
    assert.equal(incognito.includes("browser__open"), false);
    assert.equal((await ask(request)).includes(note), false);
    assert.equal(
      (await ask("write a haiku about rain", "incognito")).includes(note),
      false,
    );
  } finally {
    harness.cleanup();
  }
});

test("switching computer control off in Settings removes the computer tools from chats", async () => {
  const harness = await createH2Harness({
    respond: (call) => textReplyResponse(call.body.model ?? "gpt-5.2", "Done."),
  });
  const offered = () =>
    (harness.calls.at(-1)?.body.tools ?? []).map(
      (tool) => tool.function?.name ?? "",
    );
  const supported =
    process.platform === "darwin" || process.platform === "win32";
  try {
    assert.deepEqual(harness.runtime.getComputerControlSettings(), {
      autoApproveRoutine: false,
      enabled: true,
    });
    assert.deepEqual(
      harness.runtime.setComputerControlSettings({
        autoApproveRoutine: false,
        enabled: false,
      }),
      { autoApproveRoutine: false, enabled: false },
    );
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_computer_off",
      prompt: "open notes on this computer and type hello",
      routeId: "openai",
    });
    assert.equal(offered().includes("computer__open_app"), false);
    assert.equal(offered().includes("computer__type"), false);
    // The model is told where the owner can switch it back on.
    assert.equal(
      JSON.stringify(harness.calls.at(-1)?.body ?? {}).includes(
        "Computer control is switched off",
      ),
      supported,
    );

    harness.runtime.setComputerControlSettings({
      autoApproveRoutine: true,
      enabled: true,
    });
    await collectChat(harness.runtime, {
      chatMode: "ask",
      conversationId: "conv_computer_on",
      prompt: "open notes on this computer and type hello",
      routeId: "openai",
    });
    assert.equal(offered().includes("computer__open_app"), supported);
    assert.throws(
      () => harness.runtime.setComputerControlSettings({ enabled: true }),
      /invalid/u,
    );
  } finally {
    harness.cleanup();
  }
});

test("a folderless chat finds a named project on this computer, opens it after approval and reads it in the same turn", async () => {
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), "teyrin-h2-home-")),
  );
  const project = join(home, "Developer", "AlphaLab");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "README.md"),
    "# AlphaLab\nQuant research toolkit.\n",
  );
  const approvals: string[] = [];
  const harness = await createH2Harness({
    localFolderHome: home,
    respond: (call, index) => {
      const model = call.body.model ?? "gpt-5.2";
      if (index === 0)
        return toolCallReplyResponse(
          model,
          "call_find",
          "code__find_local_folder",
          {
            name: "alphalab",
          },
        );
      if (index === 1)
        return toolCallReplyResponse(
          model,
          "call_open",
          "code__open_local_folder",
          {
            path: project,
          },
        );
      if (index === 2)
        return toolCallReplyResponse(model, "call_read", "code__read", {
          path: "README.md",
        });
      return textReplyResponse(model, "AlphaLab is a quant research toolkit.");
    },
  });
  try {
    const events: FounderChatStreamEventV1[] = [];
    for await (const event of harness.runtime.streamChat(
      {
        chatMode: "ask",
        codeWorkspaceId: null,
        conversationId: "conv_h2_named_codebase",
        prompt: "Review the alphalab codebase",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async (request) => {
          approvals.push(`${request.kind}:${JSON.stringify(request.payload)}`);
          return { alwaysAllow: false, approved: true };
        },
      },
    )) {
      events.push(event);
    }
    const offered = (index: number) =>
      (harness.calls[index]?.body.tools ?? []).map((entry) =>
        entry.function?.name?.replace("__", "."),
      );
    assert.ok(offered(0).includes("code.find_local_folder"));
    assert.ok(offered(0).includes("code.open_local_folder"));
    assert.ok(
      !offered(0).includes("code.read"),
      "code tools wait until a folder is open",
    );
    assert.ok(offered(2).includes("code.read"));
    assert.ok(
      !offered(2).includes("code.edit"),
      "a review turn only gets read-only code tools",
    );
    assert.deepEqual(approvals, [
      `code.open_folder:${JSON.stringify({ path: project })}`,
    ]);
    const findResult = JSON.stringify(harness.calls[1]?.body.messages);
    assert.match(findResult, /Developer[\\/]+AlphaLab/u);
    const readResult = JSON.stringify(harness.calls[3]?.body.messages);
    assert.match(readResult, /Quant research toolkit/u);
    const completed = events.find((event) => event.type === "chat.completed");
    assert.ok(completed);
    const folder = harness.runtime
      .getConversationSummaries()
      .find((entry) => entry.id === "conv_h2_named_codebase")?.codeWorkspaceId;
    assert.ok(folder, "the opened folder becomes the chat's working folder");
  } finally {
    harness.cleanup();
    rmSync(home, { force: true, recursive: true });
  }
});

test("asked to start working on a named codebase, a chat opens it, moves into a new worktree after approval and edits there", async () => {
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), "teyrin-h2-home-")),
  );
  const project = join(home, "Developer", "AlphaLab");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "# AlphaLab\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-q",
    "-m",
    "init",
  );
  const approvals: string[] = [];
  const harness = await createH2Harness({
    localFolderHome: home,
    respond: (call, index) => {
      const model = call.body.model ?? "gpt-5.2";
      if (index === 0)
        return toolCallReplyResponse(
          model,
          "call_find",
          "code__find_local_folder",
          {
            name: "alphalab",
          },
        );
      if (index === 1)
        return toolCallReplyResponse(
          model,
          "call_open",
          "code__open_local_folder",
          {
            path: project,
          },
        );
      if (index === 2)
        return toolCallReplyResponse(
          model,
          "call_wt",
          "code__start_worktree",
          {},
        );
      if (index === 3)
        return toolCallReplyResponse(model, "call_edit", "code__edit", {
          content: "Roadmap notes\n",
          path: "NOTES.md",
          summary: "Add notes",
        });
      return textReplyResponse(model, "Added NOTES.md on a new branch.");
    },
  });
  try {
    for await (const event of harness.runtime.streamChat(
      {
        chatMode: "build",
        codeWorkspaceId: null,
        conversationId: "conv_h2_start_working",
        prompt: "Start working on the alphalab codebase and add a notes file",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async (request) => {
          approvals.push(request.kind);
          return { alwaysAllow: false, approved: true };
        },
      },
    )) {
      void event;
    }
    const offered = (index: number) =>
      (harness.calls[index]?.body.tools ?? []).map((entry) =>
        entry.function?.name?.replace("__", "."),
      );
    assert.ok(
      !offered(0).includes("code.start_worktree"),
      "no worktree tool before a folder is open",
    );
    assert.ok(offered(2).includes("code.start_worktree"));
    assert.ok(approvals.includes("code.open_folder"));
    assert.ok(approvals.includes("code.start_worktree"));
    assert.equal(
      existsSync(join(project, "NOTES.md")),
      false,
      "the owner's checkout is untouched",
    );
    const folderId = harness.runtime
      .getConversationSummaries()
      .find((entry) => entry.id === "conv_h2_start_working")?.codeWorkspaceId;
    assert.ok(folderId);
    const worktreeRoot = join(project, ".teyrin-worktrees", folderId);
    assert.equal(
      readFileSync(join(worktreeRoot, "NOTES.md"), "utf8"),
      "Roadmap notes\n",
      "the edit landed in the chat's new worktree",
    );
    assert.match(
      execFileSync("git", ["branch", "--show-current"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }),
      /^teyrin\//u,
    );
  } finally {
    harness.cleanup();
    rmSync(home, { force: true, recursive: true });
  }
});

test("Orchestrate sets up local Git in a project folder that has none, then runs", async () => {
  const harness = await createH2Harness({
    respond: (call) => textReplyResponse(call.body.model ?? "gpt-5.2", "Done."),
  });
  try {
    writeFileSync(join(harness.repoDir, ".env"), "TOKEN=abc\n", "utf8");
    const result = await collectChat(
      harness.runtime,
      {
        chatMode: "orchestrate",
        conversationId: "conv_orchestrate_git_init",
        prompt: "Build the project setup task",
        routeId: "auto",
      },
      { durableExecution: true },
    );
    assert.equal(result.completed?.type, "chat.completed");
    assert.match(result.text, /Set up local Git in .+ \(no online copy\)/u);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: harness.repoDir, encoding: "utf8" });
    assert.equal(git("rev-parse", "--is-inside-work-tree").trim(), "true");
    assert.equal(git("rev-list", "--count", "HEAD").trim(), "1");
    assert.equal(git("remote").trim(), "");
    // Secrets stay out of history; the project files are in it.
    const tracked = git("ls-files").split("\n");
    assert.ok(tracked.includes("package.json"));
    assert.ok(!tracked.includes(".env"));
  } finally {
    harness.cleanup();
  }
});

test("a chat keeps working after a reply Teyrin wrote itself", async () => {
  const harness = await createH2Harness({
    respond: (call) => textReplyResponse(call.body.model ?? "gpt-5.2", "Done."),
  });
  try {
    // A stray .git file makes the folder neither a repository nor one Git
    // can set up, so Orchestrate answers with its own prerequisite notice.
    writeFileSync(join(harness.repoDir, ".git"), "not a repository\n", "utf8");
    const notice = await collectChat(
      harness.runtime,
      {
        chatMode: "orchestrate",
        conversationId: "conv_local_reply_then_build",
        prompt: "try again. local only and 180 minutes",
        routeId: "auto",
      },
      { durableExecution: true },
    );
    assert.match(notice.text, /Git repository/u);
    // Replaying that stored notice as history used to fail every later turn
    // with "Assistant message trust is invalid".
    const next = await collectChat(
      harness.runtime,
      {
        chatMode: "build",
        conversationId: "conv_local_reply_then_build",
        prompt: "try again. local only and 180 minutes",
        routeId: "auto",
      },
      { durableExecution: true },
    );
    assert.equal(next.completed?.type, "chat.completed");
    assert.equal(next.text, "Done.");
  } finally {
    harness.cleanup();
  }
});

test("asked to build something new with no folder, a chat creates a project folder after approval and builds there", async () => {
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), "teyrin-h2-home-")),
  );
  const approvals: string[] = [];
  const harness = await createH2Harness({
    localFolderHome: home,
    respond: (call, index) => {
      const model = call.body.model ?? "gpt-5.2";
      if (index === 0)
        return toolCallReplyResponse(model, "call_new", "code__new_project", {
          name: "Habit Tracker",
        });
      if (index === 1)
        return toolCallReplyResponse(model, "call_edit", "code__edit", {
          content: "<!doctype html><title>Habits</title>\n",
          path: "index.html",
          summary: "Add the app",
        });
      return textReplyResponse(
        model,
        "Built it: open index.html in Teyrin Projects/habit-tracker.",
      );
    },
  });
  try {
    for await (const event of harness.runtime.streamChat(
      {
        chatMode: "auto",
        codeWorkspaceId: null,
        conversationId: "conv_h2_new_project",
        prompt: "Build me a simple habit tracker app",
        routeId: "openai",
      },
      undefined,
      {
        approveWrite: async (request) => {
          approvals.push(request.kind);
          return { alwaysAllow: false, approved: true };
        },
      },
    )) {
      void event;
    }
    const offered = (harness.calls[0]?.body.tools ?? []).map((entry) =>
      entry.function?.name?.replace("__", "."),
    );
    assert.ok(offered.includes("code.new_project"));
    assert.ok(approvals.includes("code.open_folder"));
    const folder = join(home, "Teyrin Projects", "habit-tracker");
    assert.equal(
      readFileSync(join(folder, "index.html"), "utf8"),
      "<!doctype html><title>Habits</title>\n",
    );
    const linked = harness.runtime
      .getConversationSummaries()
      .find((entry) => entry.id === "conv_h2_new_project")?.codeWorkspaceId;
    assert.ok(linked, "the new folder is the chat's working folder");
  } finally {
    harness.cleanup();
    rmSync(home, { force: true, recursive: true });
  }
});
