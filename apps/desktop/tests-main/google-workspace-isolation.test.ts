import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import * as ContextEngineModule from "@teyrin/context-engine";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import type { GoogleServiceV1 } from "../src/main/connector-tools.js";
import {
  ConversationMemoryService,
  type ConversationMemoryStore,
} from "../src/main/conversation-memory.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  GOOGLE_WORKSPACE_BLOCKED_PROVIDER_REASONS,
  GOOGLE_WORKSPACE_COMPLIANT_PROVIDER_IDS,
  GoogleWorkspaceRouteBlockedError,
  filterGoogleWorkspaceCompliantProviders,
  formatGoogleWorkspaceBlockedMessage,
  isGoogleWorkspaceCompliantRoute,
  isGoogleWorkspaceToolName,
  isOpenRouterFreeModelSlug,
  promptTargetsGoogleWorkspace,
  withOpenRouterGoogleWorkspaceZdrPolicy,
} from "../src/main/google-workspace-isolation.js";
import { safeChatError } from "../src/main/chat-errors.js";
import {
  BUILT_IN_FOUNDER_PROVIDERS,
  createGenericProviderDefinition,
  createOllamaProviderDefinition,
  createOpenRouterProviderDefinition,
  createPlanProviderDefinition,
} from "../src/main/provider-profiles.js";
import { LOCAL_CLI_PROVIDER_IDS } from "../src/main/local-cli-providers.js";

const scope = {
  tenantId: "tenant_google_iso",
  userId: "user_google_iso",
  workspaceId: "workspace_google_iso",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-28T15:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_google_iso",
  expiresAt: "2099-12-28T15:00:00.000Z",
  processInstanceId: "process_google_iso",
  scope,
  sessionId: "session_google_iso",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function textSseReply(model: string, text: string): Response {
  const lines = [
    `data: ${JSON.stringify({
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 8, prompt_tokens: 32, total_tokens: 40 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function toolCallThenTextSseReply(
  model: string,
  toolName: string,
  toolArgsJson: string,
  callId: string,
): Response {
  const lines = [
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            role: "assistant",
            tool_calls: [
              {
                function: { arguments: toolArgsJson, name: toolName },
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
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      model,
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 12, prompt_tokens: 40, total_tokens: 52 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function createFakeGoogleService(
  onCall?: (name: string) => void,
): GoogleServiceV1 {
  return {
    account: "tester@example.com",
    createDraft: async () => {
      onCall?.("gmail.create_draft");
      return { id: "draft_1" };
    },
    createEvent: async (event) => {
      onCall?.("calendar.create_event");
      return {
        attendees: [],
        description: event.description ?? "",
        end: event.end,
        id: "evt_1",
        location: event.location ?? "",
        start: event.start,
        title: event.title,
      };
    },
    listEvents: async () => {
      onCall?.("calendar.list_events");
      return [];
    },
    readDrive: async (id) => {
      onCall?.("drive.read");
      return { content: "Drive doc contents", id, title: "Plan" };
    },
    readMail: async (id) => {
      onCall?.("gmail.read");
      return {
        body: "Hello from Gmail",
        cc: "",
        from: "alice@example.com",
        id,
        snippet: "Hello",
        subject: "Test message",
        to: "tester@example.com",
        unread: true,
        webUrl: `https://mail.google.com/mail/u/0/#all/${id}`,
      };
    },
    searchDrive: async () => {
      onCall?.("drive.search");
      return [];
    },
    searchMail: async () => {
      onCall?.("gmail.search");
      return [
        {
          date: "2026-12-28T10:00:00.000Z",
          from: "alice@example.com",
          id: "msg_1",
          snippet: "Quarterly update inside",
          subject: "Quarterly update",
          to: "tester@example.com",
          unread: true,
          webUrl: "https://mail.google.com/mail/u/0/#all/msg_1",
        },
      ];
    },
    sendMail: async () => {
      onCall?.("gmail.send");
      return { id: "sent_1" };
    },
  };
}

test("Google Workspace isolation allows only the 5 verified routes and blocks all 13 non-compliant routes", () => {
  // All 5 compliant providers
  assert.deepEqual(
    [...GOOGLE_WORKSPACE_COMPLIANT_PROVIDER_IDS],
    ["ollama", "teyrin", "openrouter", "anthropic", "openai"],
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      isLocal: true,
      modelId: "qwen3:8b",
      providerId: "ollama",
    }),
    true,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://example.invalid/v1/chat/completions",
      isLocal: false,
      modelId: "qwen3:8b",
      providerId: "ollama",
    }),
    false,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://billing.teyrin.app/v1/chat/completions",
      isLocal: false,
      modelId: "deepseek-v4.1-flash",
      providerId: "teyrin",
    }),
    true,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      isLocal: false,
      modelId: "anthropic/claude-sonnet-5.6",
      providerId: "openrouter",
    }),
    true,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://api.anthropic.com/v1/messages",
      isLocal: false,
      modelId: "claude-sonnet-5-6",
      providerId: "anthropic",
    }),
    true,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://api.openai.com/v1/chat/completions",
      isLocal: false,
      modelId: "gpt-6.2-sol",
      providerId: "openai",
    }),
    true,
  );

  // All 13 blocked providers
  const blockedProviders = [
    "deepseek",
    "google",
    "mistral",
    "alibaba",
    "minimax",
    "nvidia",
    "allmodels",
    "generic",
    ...LOCAL_CLI_PROVIDER_IDS,
  ];
  assert.equal(blockedProviders.length, 13);
  for (const providerId of blockedProviders) {
    assert.equal(
      isGoogleWorkspaceCompliantRoute({ providerId }),
      false,
      `Expected ${providerId} to be blocked for Google Workspace data`,
    );
    assert.ok(
      GOOGLE_WORKSPACE_BLOCKED_PROVIDER_REASONS[providerId],
      `Expected an explicit blocked reason for ${providerId}`,
    );
  }

  // OpenRouter :free slugs are rejected
  assert.equal(
    isOpenRouterFreeModelSlug("meta-llama/llama-3.3-70b-instruct:free"),
    true,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      isLocal: false,
      modelId: "meta-llama/llama-3.3-70b-instruct:free",
      providerId: "openrouter",
    }),
    false,
  );
  assert.match(
    formatGoogleWorkspaceBlockedMessage(
      "OpenRouter",
      "openrouter",
      "meta-llama/llama-3.3-70b-instruct:free",
    ),
    /free OpenRouter endpoint/iu,
  );

  // Wrong hostname spoofing fails closed
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://evil.example/v1/chat/completions",
      providerId: "openai",
    }),
    false,
  );
  assert.equal(
    isGoogleWorkspaceCompliantRoute({
      endpoint: "https://evil.example/api/v1/chat/completions",
      providerId: "openrouter",
    }),
    false,
  );

  // Tool name detection
  for (const name of [
    "gmail.search",
    "gmail.read",
    "gmail.create_draft",
    "gmail.send",
    "calendar.list_events",
    "calendar.create_event",
    "drive.search",
    "drive.read",
  ]) {
    assert.equal(isGoogleWorkspaceToolName(name), true);
  }
  assert.equal(isGoogleWorkspaceToolName("outlook.search"), false);

  // Prompt targeting helper
  assert.equal(promptTargetsGoogleWorkspace("Check my Gmail inbox"), true);
  assert.equal(
    promptTargetsGoogleWorkspace("Check my emails", {
      hasOtherMailConnected: true,
    }),
    false,
  );
  assert.equal(
    promptTargetsGoogleWorkspace("Check my emails", {
      hasOtherMailConnected: false,
    }),
    true,
  );
});

test("withOpenRouterGoogleWorkspaceZdrPolicy strips :free models and injects provider data_collection deny + zdr true on the wire", async () => {
  const openRouterDef = createOpenRouterProviderDefinition([
    "anthropic/claude-sonnet-5.6",
    "meta-llama/llama-3.3-70b-instruct:free",
  ]);
  const zdrDef = withOpenRouterGoogleWorkspaceZdrPolicy(openRouterDef);
  assert.equal(zdrDef.policy.dataPolicy.zeroRetentionRequired, true);
  assert.equal(zdrDef.policy.endpointProfile.dataHandling.zeroRetention, true);
  assert.deepEqual(zdrDef.policy.endpointProfile.permittedModels, [
    "anthropic/claude-sonnet-5.6",
  ]);

  // All-free OpenRouter route throws
  const onlyFreeDef = createOpenRouterProviderDefinition([
    "meta-llama/llama-3.3-70b-instruct:free",
  ]);
  assert.throws(() => withOpenRouterGoogleWorkspaceZdrPolicy(onlyFreeDef));

  // Filter removes non-compliant providers while preserving compliant ones
  const filtered = filterGoogleWorkspaceCompliantProviders([
    ...BUILT_IN_FOUNDER_PROVIDERS,
    createGenericProviderDefinition({
      endpoint: "https://custom.example/v1/chat/completions",
      model: "custom-model",
    }),
    createPlanProviderDefinition({
      endpoint: "https://billing.teyrin.app/v1/chat/completions",
      models: ["deepseek-v4.1-flash"],
    }),
    createOllamaProviderDefinition("qwen3:8b"),
    openRouterDef,
  ]);
  const ids = new Set(filtered.map((item) => item.id));
  assert.deepEqual(
    ids,
    new Set(["anthropic", "ollama", "openai", "openrouter", "teyrin"]),
  );

  // Outgoing wire request through Model Fabric MUST contain provider: { data_collection: "deny", zdr: true }
  let capturedBody: Record<string, unknown> | undefined;
  const adapter = createBoundedProviderAdapter({
    fetchImplementation: async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return textSseReply("anthropic/claude-sonnet-5.6", "ZDR OK");
    },
    policy: zdrDef.policy,
  });
  for await (const event of adapter.stream(
    {
      contractVersion: "2026-08-30",
      id: "req_gw_zdr_1",
      messages: [
        {
          content: [{ text: "Summarise this email", type: "text" }],
          id: "m1",
          role: "user",
          sourceTrust: "user",
        },
      ],
      model: "anthropic/claude-sonnet-5.6",
      requirements: {
        dataClassifications: ["internal"],
        effectiveDataClassification: "internal",
        zeroRetention: true,
      },
      role: "planner",
      taskId: "task_gw_zdr_1",
    },
    { apiKey: "sk-or-test-key" },
  )) {
    void event;
  }
  assert.deepEqual(capturedBody?.["provider"], {
    data_collection: "deny",
    zdr: true,
  });
});

test("FounderStateRepository persists Google Workspace isolation monotonically across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-gw-state-"));
  const dbPath = join(dir, "state.sqlite");
  try {
    const key = new Uint8Array(32).fill(7);
    const store1 = new LocalStateStore({
      databasePath: dbPath,
      keyProvider: { getProfileKey: () => ({ key, keyId: "gw-test-key" }) },
      profileId: "gw-iso-test",
    });
    const repo1 = new FounderStateRepository(store1, scope);
    assert.equal(
      repo1.isConversationGoogleWorkspaceIsolated("conv_gw_1"),
      false,
    );
    repo1.markConversationGoogleWorkspaceIsolated("conv_gw_1");
    repo1.markConversationGoogleWorkspaceIsolated("conv_gw_1");
    assert.equal(
      repo1.isConversationGoogleWorkspaceIsolated("conv_gw_1"),
      true,
    );
    assert.equal(
      repo1.isConversationGoogleWorkspaceIsolated("conv_other"),
      false,
    );
    store1.close();

    const store2 = new LocalStateStore({
      databasePath: dbPath,
      keyProvider: { getProfileKey: () => ({ key, keyId: "gw-test-key" }) },
      profileId: "gw-iso-test",
    });
    const repo2 = new FounderStateRepository(store2, scope);
    assert.equal(
      repo2.isConversationGoogleWorkspaceIsolated("conv_gw_1"),
      true,
    );
    store2.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("ConversationMemoryService excludes Google-Workspace-isolated conversations from cross-conversation recall", async () => {
  const conversations = new Map<
    string,
    InstanceType<typeof ContextEngineModule.ConversationEventStore>
  >();
  const isolated = new Set(["conv_isolated"]);
  const store: ConversationMemoryStore = {
    listConversationIds: () => [...conversations.keys()],
    loadConversation: (id) => {
      const existing = conversations.get(id);
      if (existing) return existing;
      const created = new ContextEngineModule.ConversationEventStore();
      conversations.set(id, created);
      return created;
    },
    loadConversationInTransaction: (_tx, id) => store.loadConversation(id),
    saveConversationInTransaction: () => undefined,
    transaction: (op) => op({} as never),
  };
  store.loadConversation("conv_isolated").addMessage(scope, "conv_isolated", {
    content: "Top secret cobalt invoice number 998877 from Gmail",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });
  store.loadConversation("conv_normal").addMessage(scope, "conv_normal", {
    content: "Regular cobalt project planning notes",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  });

  const service = new ConversationMemoryService({
    complete: async () => undefined,
    engine: ContextEngineModule,
    isConversationExcluded: (id) => isolated.has(id),
    scope,
    store,
  });

  const hits = service.recall("cobalt", {
    conversationId: "conv_query",
    excludeEventIds: new Set(),
    limit: 5,
    maxCrossConversationClassification: "confidential",
  });
  assert.equal(
    hits.some((hit) => hit.conversationId === "conv_isolated"),
    false,
  );
  assert.equal(
    hits.some((hit) => hit.conversationId === "conv_normal"),
    true,
  );

  // Explicit reindex also respects exclusion.
  service.reindex("conv_isolated");
  const hitsAfterReindex = service.recall("998877", {
    conversationId: "conv_query",
    excludeEventIds: new Set(),
    limit: 5,
    maxCrossConversationClassification: "confidential",
  });
  assert.equal(hitsAfterReindex.length, 0);
});

test("End-to-end chat runtime enforces Google Workspace isolation across turns, OpenRouter ZDR wire flags, and Cloud Sync exclusion", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-gw-e2e-"));
  const requests: {
    readonly body: Record<string, unknown>;
    readonly endpoint: string;
  }[] = [];
  const googleCalls: string[] = [];
  let openRouterTurnCalls = 0;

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
            const endpoint = String(input);
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<
              string,
              unknown
            >;
            requests.push({ body, endpoint });
            if (endpoint.includes("openrouter.ai")) {
              openRouterTurnCalls += 1;
              if (openRouterTurnCalls === 1) {
                return toolCallThenTextSseReply(
                  String(body["model"] ?? "anthropic/claude-sonnet-5.6"),
                  "gmail__search",
                  JSON.stringify({ query: "is:unread" }),
                  "call_gmail_1",
                );
              }
              return textSseReply(
                String(body["model"] ?? "anthropic/claude-sonnet-5.6"),
                "Found one unread quarterly update email.",
              );
            }
            if (endpoint.includes("127.0.0.1:11434")) {
              return textSseReply(
                String(body["model"] ?? "qwen3:8b"),
                "Local Ollama handled the follow-up safely.",
              );
            }
            return textSseReply(
              String(body["model"] ?? "deepseek-flash"),
              "Should never reach DeepSeek",
            );
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [
        {
          digest: "sha256:test",
          modifiedAt: "2026-12-28T00:00:00.000Z",
          name: "qwen3:8b",
          sizeBytes: 4_000_000_000,
        },
      ],
      encryption: testEncryption,
      modelCatalogueFetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                architecture: {
                  input_modalities: ["text"],
                  output_modalities: ["text"],
                },
                context_length: 200_000,
                id: "anthropic/claude-sonnet-5.6",
                name: "Claude Sonnet 5.6",
                pricing: { completion: "0.000015", prompt: "0.000003" },
                supported_parameters: [
                  "tools",
                  "tool_choice",
                  "response_format",
                ],
              },
            ],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
    },
  );

  try {
    await runtime.configureProvider("deepseek", "sk-test-deepseek-1234567890");
    await runtime.configureProvider(
      "openrouter",
      "sk-or-test-openrouter-1234567890",
    );
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "deepseek",
    });
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openrouter",
    });
    runtime.setAutomaticMemoryPreference("off");

    const services = {
      google: createFakeGoogleService((name) => googleCalls.push(name)),
    };

    // 1. Explicit DeepSeek asking to check Gmail MUST fail before calling DeepSeek or Gmail.
    await assert.rejects(async () => {
      for await (const event of runtime.streamChat(
        {
          chatMode: "ask",
          conversationId: "conv_gw_blocked_turn1",
          prompt: "Please check my Gmail inbox for unread invoices.",
          routeId: "deepseek",
        },
        undefined,
        {
          approveWrite: async () => ({ alwaysAllow: false, approved: true }),
          services,
        },
      )) {
        void event;
      }
    }, /Google Workspace data protection blocked DeepSeek/iu);
    assert.equal(requests.length, 0);
    assert.equal(googleCalls.length, 0);

    // 2. OpenRouter calling gmail.search MUST succeed, persist isolation, and send ZDR payload flags!
    let sawCompleted = false;
    for await (const event of runtime.streamChat(
      {
        chatMode: "ask",
        conversationId: "conv_gw_openrouter",
        modelId: "anthropic/claude-sonnet-5.6",
        prompt: "Search my Gmail for unread messages.",
        routeId: "openrouter",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        services,
      },
    )) {
      if (event.type === "chat.completed") sawCompleted = true;
    }
    assert.equal(sawCompleted, true);
    assert.deepEqual(googleCalls, ["gmail.search"]);
    const openRouterCalls = requests.filter((req) =>
      req.endpoint.includes("openrouter.ai"),
    );
    assert.ok(openRouterCalls.length >= 2);
    for (const call of openRouterCalls) {
      assert.deepEqual(call.body["provider"], {
        data_collection: "deny",
        zdr: true,
      });
    }

    // Conversation view & summary expose durable taint flag.
    const view = await runtime.getConversation("conv_gw_openrouter");
    assert.equal(view.googleWorkspaceIsolated, true);
    const summaries = runtime.getConversationSummaries(false);
    assert.equal(
      summaries.find((item) => item.id === "conv_gw_openrouter")
        ?.googleWorkspaceIsolated,
      true,
    );

    // Cloud Sync MUST exclude Google-Workspace-isolated conversations.
    const syncExport = runtime.exportCloudSyncConversations([]);
    assert.equal(
      syncExport.conversations.some((c) => c.id === "conv_gw_openrouter"),
      false,
    );
    assert.equal(
      syncExport.skippedLocalOnly.some((c) => c.id === "conv_gw_openrouter"),
      true,
    );

    // 3. Turn 2 in that SAME conversation switched to DeepSeek MUST fail before sending a single byte.
    const requestsBeforeDeepSeek = requests.length;
    await assert.rejects(async () => {
      for await (const event of runtime.streamChat(
        {
          chatMode: "ask",
          conversationId: "conv_gw_openrouter",
          prompt: "Now summarise that again in one bullet point.",
          routeId: "deepseek",
        },
        undefined,
        {
          approveWrite: async () => ({ alwaysAllow: false, approved: true }),
          services,
        },
      )) {
        void event;
      }
    }, /Google Workspace data protection blocked DeepSeek/iu);
    assert.equal(requests.length, requestsBeforeDeepSeek);

    // 4. Turn 2 in that SAME conversation switched to Ollama succeeds locally!
    let ollamaCompleted = false;
    for await (const event of runtime.streamChat(
      {
        chatMode: "ask",
        conversationId: "conv_gw_openrouter",
        modelId: "qwen3:8b",
        prompt: "Now summarise that locally.",
        routeId: "ollama",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        services,
      },
    )) {
      if (event.type === "chat.completed") ollamaCompleted = true;
    }
    assert.equal(ollamaCompleted, true);
    assert.ok(requests.some((req) => req.endpoint.includes("127.0.0.1:11434")));
  } finally {
    await runtime.dispose();
    rmSync(userDataDir, { force: true, recursive: true });
  }
});

test("tightened promptTargetsGoogleWorkspace ignores ordinary phrases and matches account prompts", () => {
  // False positives reported in Round 8 must NOT be treated as Google Workspace prompts.
  for (const ordinary of [
    "How long is the drive to York?",
    "Draft a project schedule",
    "How can I organise meetings?",
    "What is 2 + 2?",
  ]) {
    assert.equal(
      promptTargetsGoogleWorkspace(ordinary),
      false,
      `Expected ordinary prompt to return false: ${ordinary}`,
    );
  }

  for (const googlePrompt of [
    "Please check my Gmail inbox for unread invoices.",
    "Check my calendar for Tuesday",
    "Check my Google Drive for Q3 notes",
    "What's on my schedule tomorrow?",
    "Who emailed me today?",
    "Search my emails for the GoAhead quote",
  ]) {
    assert.equal(
      promptTargetsGoogleWorkspace(googlePrompt),
      true,
      `Expected Google Workspace prompt to return true: ${googlePrompt}`,
    );
  }
});

test("GoogleWorkspaceRouteBlockedError preserves readable guidance through safeChatError", () => {
  const err = new GoogleWorkspaceRouteBlockedError({
    code: "google_workspace_route_blocked",
    message:
      "Google Workspace data protection blocked DeepSeek: DeepSeek's direct API terms permit model training on API data by default. Choose Ollama, OpenRouter (Zero Data Retention), Anthropic API, OpenAI API, or a Teyrin plan, or start a new chat without Google data.",
    providerName: "DeepSeek",
    reason:
      "DeepSeek's direct API terms permit model training on API data by default.",
  });
  assert.equal(safeChatError(err), err.message);
  assert.match(safeChatError(err), /start a new chat without Google data/iu);
});

test("Google Workspace chat excludes Google data from memory extraction and honours excludeMemory", async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), "teyrin-gw-mem-"));
  const sentBodies: Record<string, unknown>[] = [];
  let openRouterCall = 0;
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
            sentBodies.push(
              JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            );
            if (String(input).includes("openrouter.ai")) {
              openRouterCall += 1;
              if (openRouterCall === 1) {
                return toolCallThenTextSseReply(
                  "anthropic/claude-sonnet-5.6",
                  "gmail__search",
                  JSON.stringify({ query: "ZXQ-9981" }),
                  "call_gw_mem_1",
                );
              }
              return textSseReply(
                "anthropic/claude-sonnet-5.6",
                "Summary of secret Google email code ZXQ-9981.",
              );
            }
            return textSseReply("qwen3:8b", "4");
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [
        {
          digest: "sha256:test",
          modifiedAt: "2026-12-28T00:00:00.000Z",
          name: "qwen3:8b",
          sizeBytes: 4_000_000_000,
        },
      ],
      encryption: testEncryption,
      modelCatalogueFetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                architecture: {
                  input_modalities: ["text"],
                  output_modalities: ["text"],
                },
                context_length: 200_000,
                id: "anthropic/claude-sonnet-5.6",
                name: "Claude Sonnet 5.6",
                pricing: { completion: "0.000015", prompt: "0.000003" },
                supported_parameters: [
                  "tools",
                  "tool_choice",
                  "response_format",
                ],
              },
            ],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
    },
  );
  try {
    await runtime.configureProvider(
      "openrouter",
      "sk-or-test-openrouter-1234567890",
    );
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openrouter",
    });
    runtime.setAutomaticMemoryPreference("on");
    const services = { google: createFakeGoogleService() };

    // Turn with excludeMemory: true — pinned memory MUST NOT enter the prompt and no Google data leaks.
    for await (const event of runtime.streamChat(
      {
        chatMode: "ask",
        conversationId: "conv_gw_excl",
        excludeMemory: true,
        modelId: "anthropic/claude-sonnet-5.6",
        prompt: "Check my Gmail inbox for ZXQ-9981.",
        routeId: "openrouter",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        services,
      },
    )) {
      void event;
    }

    // Ordinary follow-up chat MUST NOT see any Google Workspace data in prompt or taint flag.
    const ordinaryPayloadBefore = sentBodies.length;
    for await (const event of runtime.streamChat(
      {
        chatMode: "ask",
        conversationId: "conv_ordinary_clean",
        modelId: "qwen3:8b",
        prompt: "What is 2 + 2?",
        routeId: "ollama",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        services,
      },
    )) {
      void event;
    }
    const ordinaryBody = JSON.stringify(
      sentBodies[ordinaryPayloadBefore] ?? {},
    );
    assert.doesNotMatch(ordinaryBody, /ZXQ-9981/iu);
    assert.equal(
      (await runtime.getConversation("conv_gw_excl")).googleWorkspaceIsolated,
      true,
    );
    assert.equal(
      Boolean(
        (await runtime.getConversation("conv_ordinary_clean"))
          .googleWorkspaceIsolated,
      ),
      false,
    );
  } finally {
    await runtime.dispose();
    rmSync(userDataDir, { force: true, recursive: true });
  }
});
