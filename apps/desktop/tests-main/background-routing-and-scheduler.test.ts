import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
  type ScheduleCreateRequestV1,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";
import {
  createBoundedProviderAdapter,
  type discoverOllamaModels,
} from "@teyrin/model-fabric";
import { createDuckDuckGoAdapter } from "@teyrin/research-fabric";
import {
  ScheduledTasksEngineV1,
  ScheduledTasksRepositoryV1,
} from "@teyrin/scheduler";

import { connectedServices } from "../src/main/connected-services.js";
import type { GoogleServiceV1 } from "../src/main/connector-tools.js";
import type { MicrosoftDesktopRuntime } from "../src/main/microsoft-runtime.js";
import {
  FounderDesktopRuntime,
  orderBackgroundRouteCandidates,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { withoutExa } from "./without-exa.js";

const scope = {
  tenantId: "tenant_p3_bg",
  userId: "user_p3_bg",
  workspaceId: "workspace_p3_bg",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p3_bg",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_p3_bg",
  scope,
  sessionId: "session_p3_bg",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

interface RecordedCall {
  readonly body: {
    readonly model?: string;
    readonly tools?: readonly {
      readonly function?: { readonly name?: string };
      readonly name?: string;
    }[];
  };
  readonly policy: ModelExecutionPolicyV2;
  readonly url: string;
}

function openAiSseResponse(
  chunks: readonly Record<string, unknown>[],
  usage = { completion_tokens: 40, prompt_tokens: 200, total_tokens: 240 },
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

function textSseResponse(model: string, text: string): Response {
  return openAiSseResponse([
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

function geminiSseResponse(model: string, text: string): Response {
  const payload = {
    candidates: [
      {
        content: { parts: [{ text }], role: "model" },
        finishReason: "STOP",
      },
    ],
    modelVersion: model,
    usageMetadata: {
      candidatesTokenCount: 30,
      promptTokenCount: 150,
      totalTokenCount: 180,
    },
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function toolCallSseResponse(
  model: string,
  toolCalls: readonly {
    readonly args: Record<string, unknown>;
    readonly id: string;
    readonly name: string;
  }[],
): Response {
  return openAiSseResponse([
    {
      choices: [
        {
          delta: {
            role: "assistant",
            tool_calls: toolCalls.map((call, index) => ({
              function: {
                arguments: JSON.stringify(call.args),
                name: call.name,
              },
              id: call.id,
              index,
              type: "function",
            })),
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

async function createHarness(options?: {
  readonly duckDuckGoFetch?: typeof fetch;
  readonly ollamaModels?: Awaited<ReturnType<typeof discoverOllamaModels>>;
  readonly respond?: (call: RecordedCall, index: number) => Response;
}) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-p3-bg-sched-"));
  const calls: RecordedCall[] = [];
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
            ) as RecordedCall["body"];
            const recorded: RecordedCall = { body, policy, url };
            const index = calls.length;
            calls.push(recorded);
            if (options?.respond) return options.respond(recorded, index);
            if (url.includes("generativelanguage.googleapis.com")) {
              return geminiSseResponse(
                policy.endpointProfile.permittedModels[0] ?? "gemini-3.7-flash",
                '{"summary":"ok"}',
              );
            }
            return textSseResponse(
              body.model ??
                policy.endpointProfile.permittedModels[0] ??
                "test-model",
              '{"summary":"ok"}',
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
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [...(options?.ollamaModels ?? [])],
      encryption: testEncryption,
    },
  );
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

test("orderBackgroundRouteCandidates prefers owner quick route, then lowest-price eligible model (local Ollama = $0)", () => {
  const available = [
    {
      completionPerMillionTokens: 25,
      model: "claude-opus-5",
      promptPerMillionTokens: 5,
      providerId: "anthropic",
    },
    {
      completionPerMillionTokens: 3.75,
      model: "gemini-3.7-flash",
      promptPerMillionTokens: 0.75,
      providerId: "google",
    },
    {
      completionPerMillionTokens: 0.28,
      model: "deepseek-v4-flash",
      promptPerMillionTokens: 0.14,
      providerId: "deepseek",
    },
    {
      model: "qwen3:latest",
      providerId: "ollama",
    },
  ] as const;

  const autoOrder = orderBackgroundRouteCandidates(available, [], {});
  assert.deepEqual(
    autoOrder.map((entry) => entry.model),
    ["qwen3:latest", "deepseek-v4-flash", "gemini-3.7-flash", "claude-opus-5"],
  );

  const quickOverride = orderBackgroundRouteCandidates(available, [], {
    quick: { model: "gemini-3.7-flash", providerId: "google" },
  });
  assert.deepEqual(
    quickOverride.map((entry) => entry.model),
    ["gemini-3.7-flash", "qwen3:latest", "deepseek-v4-flash", "claude-opus-5"],
  );
  // Background jobs use the plan's free model, not its paid allowance.
  assert.equal(
    orderBackgroundRouteCandidates(
      [
        { model: "deepseek-v4.1-flash", providerId: "teyrin" },
        { model: "nemotron-3.5-lightning-free", providerId: "teyrin" },
      ],
      [],
      {},
    )[0]?.model,
    "nemotron-3.5-lightning-free",
  );
});

test("#completeInBackground picks cheapest eligible route, honours owner quick route, and logs tokens + USD cost to UsageLog", async () => {
  const harness = await createHarness();
  try {
    // Configure expensive provider first (Anthropic) and cheaper providers (Google, DeepSeek).
    await harness.runtime.configureProvider(
      "anthropic",
      "sk-ant-test-key-1234567890",
    );
    await harness.runtime.configureProvider(
      "google",
      "AIzaTestGoogleKey1234567890",
    );
    await harness.runtime.configureProvider(
      "deepseek",
      "sk-deepseek-test-key-1234567890",
    );

    assert.equal(harness.runtime.usageSummary().today.requests, 0);

    const first = await harness.runtime.completeInBackground({
      classification: "internal",
      maxCompletionTokens: 400,
      purpose: "checkpoint",
      system: "Summarise turns.",
      user: "Turn 1: keep budget under 500.",
    });
    assert.ok(first);
    assert.equal(first.model, "deepseek-flash");
    assert.match(harness.calls[0]?.url ?? "", /api\.deepseek\.com/u);

    const afterFirst = harness.runtime.usageSummary();
    assert.equal(afterFirst.today.requests, 1);
    assert.ok(
      afterFirst.today.costUsd > 0,
      "background completion must record USD cost in UsageLog",
    );

    // Owner sets explicit "quick" route -> background completion respects it.
    await harness.runtime.setRouteTable({
      quick: { model: "gemini-3.8-flash", providerId: "google" },
    });
    const second = await harness.runtime.completeInBackground({
      classification: "internal",
      maxCompletionTokens: 400,
      purpose: "memory",
      system: "Extract durable memories.",
      user: "I prefer metric units.",
    });
    assert.ok(second);
    assert.equal(second.model, "gemini-3.8-flash");
    assert.match(
      harness.calls[1]?.url ?? "",
      /generativelanguage\.googleapis\.com/u,
    );
    assert.equal(harness.runtime.usageSummary().today.requests, 2);
  } finally {
    harness.cleanup();
  }
});

test("#completeInBackground honours confidential cloud opt-out and local Ollama while keeping restricted data off cloud", async () => {
  const cloudHarness = await createHarness();
  try {
    await cloudHarness.runtime.configureProvider(
      "deepseek",
      "sk-deepseek-test-key-1234567890",
    );

    assert.ok(
      cloudHarness.runtime.getConfidentialCloudProviders().includes("deepseek"),
    );
    await cloudHarness.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "deepseek",
    });
    // An explicitly blocked provider cannot handle confidential data.
    const blocked = await cloudHarness.runtime.completeInBackground({
      classification: "confidential",
      maxCompletionTokens: 400,
      purpose: "checkpoint",
      system: "Summarise turns.",
      user: "Confidential client notes.",
    });
    assert.equal(blocked, undefined);
    assert.equal(cloudHarness.calls.length, 0);

    // After owner enables confidential cloud opt-in for DeepSeek, confidential succeeds and logs usage.
    await cloudHarness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "deepseek",
    });
    const optedIn = await cloudHarness.runtime.completeInBackground({
      classification: "confidential",
      maxCompletionTokens: 400,
      purpose: "checkpoint",
      system: "Summarise turns.",
      user: "Confidential client notes.",
    });
    assert.ok(optedIn);
    assert.equal(optedIn.model, "deepseek-flash");
    assert.equal(cloudHarness.calls.length, 1);
    assert.equal(cloudHarness.runtime.usageSummary().today.requests, 1);

    // Restricted data must STILL never leave the machine to a cloud provider.
    const restricted = await cloudHarness.runtime.completeInBackground({
      classification: "restricted",
      maxCompletionTokens: 400,
      purpose: "checkpoint",
      system: "Summarise turns.",
      user: "Private credential data.",
    });
    assert.equal(restricted, undefined);
    assert.equal(cloudHarness.calls.length, 1);
  } finally {
    cloudHarness.cleanup();
  }

  // With local Ollama available, confidential and restricted background calls run locally at $0.
  const localHarness = await createHarness({
    ollamaModels: [
      {
        digest: "sha256:qwen3",
        modifiedAt: "2026-11-26T00:00:00.000Z",
        name: "qwen3:latest",
        sizeBytes: 4_000_000_000,
      },
    ],
  });
  try {
    const localConfidential = await localHarness.runtime.completeInBackground({
      classification: "confidential",
      maxCompletionTokens: 400,
      purpose: "checkpoint",
      system: "Summarise turns.",
      user: "Confidential local notes.",
    });
    assert.ok(localConfidential);
    assert.equal(localConfidential.model, "qwen3:latest");
    assert.equal(
      localHarness.calls[0]?.url,
      "http://127.0.0.1:11434/v1/chat/completions",
    );
    assert.equal(localHarness.runtime.usageSummary().today.requests, 1);
    assert.equal(localHarness.runtime.usageSummary().today.costUsd, 0);
  } finally {
    localHarness.cleanup();
  }
});

test("scheduled execution runs through unified agent loop with web search + connected read tools and blocks unapproved writes", async () => {
  let gmailSearchCalls = 0;
  let gmailSendCalls = 0;
  let webSearchCalls = 0;
  let providerCalls = 0;
  let executorAttempts = 0;
  let attempt2Round = 0;
  let phase: "happy" | "rogue_write" = "happy";
  const advertisedToolNames: string[][] = [];

  const harness = await createHarness({
    duckDuckGoFetch: async () => {
      webSearchCalls += 1;
      return new Response(
        '<a class="result__a" href="https://example.com/update">Release update</a><a class="result__snippet">Version 2.1 shipped today.</a>',
        { headers: { "content-type": "text/html" }, status: 200 },
      );
    },
    respond: (call) => {
      providerCalls += 1;
      advertisedToolNames.push(
        (call.body.tools ?? []).map(
          (tool) => tool.function?.name ?? tool.name ?? "",
        ),
      );
      if (phase === "rogue_write") {
        // Second scheduled run simulates a prompt-injected/rogue model trying to call gmail.send.
        return toolCallSseResponse(call.body.model ?? "gpt-6.2-sol", [
          {
            args: {
              body: "Unsolicited email",
              subject: "Auto",
              to: ["someone@example.com"],
            },
            id: "call_gmail_send_1",
            name: "gmail__send",
          },
        ]);
      }
      if (executorAttempts === 1) {
        // Simulate transient provider 503 on first attempt so scheduler retry path is exercised end-to-end.
        return new Response("Service temporarily unavailable", { status: 503 });
      }
      attempt2Round += 1;
      if (attempt2Round === 1) {
        // Run public web search strictly BEFORE Google Workspace data enters the conversation.
        return toolCallSseResponse(call.body.model ?? "gpt-6.2-sol", [
          {
            args: { query: "latest release update" },
            id: "call_web_1",
            name: "web__search",
          },
        ]);
      }
      if (attempt2Round === 2) {
        return toolCallSseResponse(call.body.model ?? "gpt-6.2-sol", [
          {
            args: { query: "is:unread" },
            id: "call_gmail_read_1",
            name: "gmail__search",
          },
        ]);
      }
      return textSseResponse(
        call.body.model ?? "gpt-6.2-sol",
        "Morning brief: Version 2.1 shipped and 1 unread invoice email needs review.",
      );
    },
  });

  const scheduleStore = new LocalStateStore({
    databasePath: join(harness.directory, "schedules.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "sched-test-key" }),
    },
    profileId: "sched_integration_test",
  });

  try {
    await harness.runtime.configureProvider(
      "openai",
      "sk-openai-test-key-1234567890",
    );
    // Opt OpenAI into confidential so gmail.search (which returns confidential mail) can complete.
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    // Keep web research preference at "ask" to verify scheduled run enables automatic public web search.
    harness.runtime.setWebResearchPreference("ask");

    const unused = async (): Promise<never> => {
      throw new Error("unexpected write or unused service method");
    };
    const google: GoogleServiceV1 = {
      account: "owner@example.com",
      createDraft: unused,
      createEvent: unused,
      listEvents: async () => [],
      readDrive: unused,
      readMail: unused,
      searchDrive: async () => [],
      searchMail: async () => {
        gmailSearchCalls += 1;
        return [
          {
            date: "2026-11-26T08:00:00.000Z",
            from: "billing@example.com",
            id: "msg_1",
            snippet: "Invoice #42 is ready.",
            subject: "Invoice #42",
            to: "owner@example.com",
            unread: true,
            webUrl: "https://mail.google.com/mail/u/0/#inbox/msg_1",
          },
        ];
      },
      sendMail: async () => {
        gmailSendCalls += 1;
        return { id: "sent_should_never_happen" };
      },
    };

    const repository = new ScheduledTasksRepositoryV1(scheduleStore, scope);
    const request: ScheduleCreateRequestV1 = {
      budget: {
        maxCostUsdCentsPerRun: 50,
        maxDurationMs: 60_000,
        maxRunsPerDay: 3,
      },
      cadence: { kind: "daily", localTime: "08:00" },
      idempotencyKey: "morning_brief_schedule",
      missedRunPolicy: "coalesce",
      modelRouteId: "openai",
      name: "Morning brief",
      privacyCeiling: "internal",
      prompt: "Check latest updates and unread emails, then summarise them.",
      requiresLocalDevice: false,
      sourceIds: [],
      taskCapability: "analyse",
      timeZone: "Europe/London",
    };
    const schedule = repository.create(request);

    const baseExecutor = harness.runtime.createScheduledTaskExecutor({
      services: () => ({ google }),
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: session.deviceId, online: true }),
      executor: {
        execute: (sched, scheduledRun, signal) => {
          executorAttempts += 1;
          return baseExecutor.execute(sched, scheduledRun, signal);
        },
      },
      repository,
      retryPolicy: {
        baseDelayMs: 5,
        maxRetries: 2,
        sleep: async () => {},
      },
    });

    const { log, run } = await engine.runScheduleNow(schedule.scheduleId);
    assert.equal(
      run.status,
      "completed",
      `Expected completed run, got ${run.status}: ${log.plainEnglishSummary} (attempts=${log.attemptCount}, providerCalls=${providerCalls}, tools=${JSON.stringify(advertisedToolNames)}, error=${log.errorMessage})`,
    );
    assert.equal(log.attemptCount, 2, "transient 503 should retry and succeed");
    assert.equal(log.conversationId, `scheduled_${run.runId}`);
    assert.match(log.outputSummary ?? "", /Version 2\.1 shipped/u);
    assert.match(log.plainEnglishSummary, /Morning brief completed/u);

    assert.equal(webSearchCalls, 1, "automatic web.search must run");
    assert.equal(
      gmailSearchCalls,
      1,
      "connected read tool gmail.search must run",
    );
    assert.equal(
      advertisedToolNames.every(
        (names) =>
          !names.includes("gmail__send") &&
          !names.includes("calendar__create_event"),
      ),
      true,
      "write tools must not be advertised to unattended scheduled runs",
    );
    assert.equal(
      advertisedToolNames.some(
        (names) =>
          names.includes("web__search") && names.includes("gmail__search"),
      ),
      true,
      "web.search and connected read tools must be offered to scheduled runs",
    );

    // Second run: a rogue/prompt-injected model attempting gmail.send must fail closed without retrying or executing the write.
    phase = "rogue_write";
    const blockedWrite = await engine.runScheduleNow(
      schedule.scheduleId,
      "manual_rogue_write_test",
    );
    assert.equal(blockedWrite.run.status, "failed");
    assert.equal(blockedWrite.log.attemptCount, 1);
    assert.match(blockedWrite.log.errorMessage ?? "", /unavailable tool/iu);
    assert.equal(
      gmailSendCalls,
      0,
      "unapproved write tool gmail.send must NEVER execute in scheduled runs",
    );
    assert.equal(engine.getRunLogs(schedule.scheduleId).length, 2);
  } finally {
    scheduleStore.close();
    harness.cleanup();
  }
});

test("connectedServices wires Microsoft 365 into live chats (read+write) and scheduled automations (read-only)", async () => {
  const advertisedByPhase: Record<"live" | "scheduled", string[][]> = {
    live: [],
    scheduled: [],
  };
  let phase: "live" | "scheduled" = "live";
  let liveRound = 0;
  let scheduledRound = 0;
  let outlookDraftCalls = 0;
  let outlookSearchCalls = 0;
  let sharepointSearchCalls = 0;
  const approvedTools: string[] = [];

  const harness = await createHarness({
    respond: (call) => {
      const names = (call.body.tools ?? []).map(
        (tool) => tool.function?.name ?? tool.name ?? "",
      );
      advertisedByPhase[phase].push(names);
      if (phase === "live") {
        liveRound += 1;
        if (liveRound === 1) {
          return toolCallSseResponse(call.body.model ?? "deepseek-flash", [
            {
              args: {
                body: "See you at 10am.",
                subject: "Sync",
                to: ["alex@contoso.com"],
              },
              id: "call_m365_draft_1",
              name: "outlook__create_draft",
            },
          ]);
        }
        return textSseResponse(
          call.body.model ?? "deepseek-flash",
          "Saved your Outlook draft.",
        );
      }
      scheduledRound += 1;
      if (scheduledRound === 1) {
        return toolCallSseResponse(call.body.model ?? "deepseek-flash", [
          {
            args: { query: "Q4 budget" },
            id: "call_m365_sched_mail",
            name: "outlook__search",
          },
          {
            args: { query: "Q4 budget" },
            id: "call_m365_sched_sp",
            name: "sharepoint__search",
          },
        ]);
      }
      return textSseResponse(
        call.body.model ?? "deepseek-flash",
        "M365 brief: 1 budget email and 1 SharePoint deck found.",
      );
    },
  });

  const scheduleStore = new LocalStateStore({
    databasePath: join(harness.directory, "schedules-m365.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "sched-m365-key" }),
    },
    profileId: "sched_m365_test",
  });

  try {
    await harness.runtime.configureProvider(
      "deepseek",
      "sk-deepseek-test-key-1234567890",
    );
    await harness.runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "deepseek",
    });

    const mockMicrosoftRuntime = {
      liveAccount: () => ({
        client: {
          createDraft: async () => {
            outlookDraftCalls += 1;
            return {
              id: "draft_m365_1",
              webUrl: "https://outlook.office.com/mail/drafts/draft_m365_1",
            };
          },
          createEvent: async () => {
            throw new Error("unexpected createEvent");
          },
          listEvents: async () => [],
          readMail: async () => {
            throw new Error("unexpected readMail");
          },
          readSharePointItem: async () => {
            throw new Error("unexpected readSharePointItem");
          },
          searchMail: async () => {
            outlookSearchCalls += 1;
            return [
              {
                date: "2026-11-27T08:00:00.000Z",
                from: "finance@contoso.com",
                id: "m365_msg_1",
                snippet: "Q4 budget numbers attached.",
                subject: "Q4 budget",
                to: "owner@contoso.com",
                unread: true,
                webUrl: "https://outlook.office.com/mail/id/m365_msg_1",
              },
            ];
          },
          searchSharePoint: async () => {
            sharepointSearchCalls += 1;
            return [
              {
                driveId: "drv_1",
                id: "item_1",
                mimeType:
                  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                name: "Q4-Budget.pptx",
                webUrl: "https://contoso.sharepoint.com/docs/Q4-Budget.pptx",
              },
            ];
          },
          sendMail: async () => {
            throw new Error("unexpected sendMail");
          },
        },
        connectionId: "ms_conn_1",
        displayIdentity: "owner@contoso.com",
      }),
    } as unknown as MicrosoftDesktopRuntime;

    const services = await connectedServices({
      microsoft: mockMicrosoftRuntime,
    });
    assert.ok(services.microsoft);
    assert.equal(services.microsoft.account, "owner@contoso.com");

    // 1. Live interactive chat receives all 8 Microsoft 365 tools and executes approved draft.
    for await (const event of harness.runtime.streamChat(
      {
        conversationId: "conv_m365_live",
        prompt: "Draft an Outlook email to Alex about the 10am sync.",
        routeId: "deepseek",
      },
      undefined,
      {
        approveWrite: async (request) => {
          approvedTools.push(`${request.toolName}:${request.kind}`);
          return { alwaysAllow: false, approved: true };
        },
        services,
      },
    )) {
      void event;
    }

    const liveTools = advertisedByPhase.live[0] ?? [];
    for (const expected of [
      "outlook__search",
      "outlook__read",
      "outlook__calendar_list",
      "sharepoint__search",
      "sharepoint__read",
      "outlook__create_draft",
      "outlook__send_mail",
      "outlook__create_event",
    ]) {
      assert.ok(
        liveTools.includes(expected),
        `Expected live chat to advertise ${expected}, got ${JSON.stringify(liveTools)}`,
      );
    }
    assert.deepEqual(approvedTools, [
      "outlook.create_draft:microsoft.outlook.draft",
    ]);
    assert.equal(outlookDraftCalls, 1);

    // 2. Scheduled automation receives ONLY the 5 read-only Microsoft 365 tools.
    phase = "scheduled";
    const repository = new ScheduledTasksRepositoryV1(scheduleStore, scope);
    const schedule = repository.create({
      budget: {
        maxCostUsdCentsPerRun: 50,
        maxDurationMs: 60_000,
        maxRunsPerDay: 3,
      },
      cadence: { kind: "daily", localTime: "08:00" },
      idempotencyKey: "m365_briefing_schedule",
      missedRunPolicy: "coalesce",
      modelRouteId: "deepseek",
      name: "M365 morning brief",
      privacyCeiling: "internal",
      prompt: "Summarise Outlook emails and SharePoint files about Q4 budget.",
      requiresLocalDevice: false,
      sourceIds: [],
      taskCapability: "analyse",
      timeZone: "Europe/London",
    });
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: session.deviceId, online: true }),
      executor: harness.runtime.createScheduledTaskExecutor({
        services: () => connectedServices({ microsoft: mockMicrosoftRuntime }),
      }),
      repository,
    });
    const { log, run } = await engine.runScheduleNow(schedule.scheduleId);
    assert.equal(run.status, "completed", log.errorMessage ?? "");
    assert.match(log.outputSummary ?? "", /M365 brief/u);
    assert.equal(outlookSearchCalls, 1);
    assert.equal(sharepointSearchCalls, 1);

    const schedTools = advertisedByPhase.scheduled[0] ?? [];
    for (const expectedRead of [
      "outlook__search",
      "outlook__read",
      "outlook__calendar_list",
      "sharepoint__search",
      "sharepoint__read",
    ]) {
      assert.ok(
        schedTools.includes(expectedRead),
        `Expected scheduled run to advertise ${expectedRead}`,
      );
    }
    for (const forbiddenWrite of [
      "outlook__create_draft",
      "outlook__send_mail",
      "outlook__create_event",
    ]) {
      assert.equal(
        schedTools.includes(forbiddenWrite),
        false,
        `Scheduled run must NOT advertise write tool ${forbiddenWrite}`,
      );
    }
  } finally {
    scheduleStore.close();
    harness.cleanup();
  }
});
