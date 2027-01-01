import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import type {
  BoundedProviderAdapterOptions,
  OllamaModel,
  ProviderAdapter,
} from "@teyrin/model-fabric";

import { createCompanionRuntimeBridge } from "../src/main/companion-bridge.js";
import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import { CompanionServerV1 } from "../src/main/companion-server.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { rtLoadRelevanceGatedMemoryForTurn } from "../src/main/founder-runtime-memory.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import { LocalSemanticEmbedder } from "../src/main/local-embedder.js";
import type { DesktopScheduledTaskRuntime } from "../src/main/scheduled-task-runtime.js";
import type { DesktopWorkspaceRuntime } from "../src/main/workspace-runtime.js";

const mockEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (text) => Buffer.from(text, "utf8"),
  isEncryptionAvailable: () => true,
};

const MOCK_OLLAMA_MODELS: readonly OllamaModel[] = [
  {
    digest: "sha256:mock-steps36",
    modifiedAt: "2026-12-30T10:00:00.000Z",
    name: "llama3.2:latest",
    sizeBytes: 1_000,
  },
];

function mockAdapterFactory(
  streamFn: (request: ModelRequest) => AsyncGenerator<ModelEvent>,
): (options: BoundedProviderAdapterOptions) => ProviderAdapter {
  return (options) => ({
    route: {
      endpoint: options.policy.endpointProfile.endpoint,
      id: options.policy.endpointProfile.id,
      kind: "direct" as const,
    },
    stream: (request) => streamFn(request),
  });
}

function makeSession(
  workspaceId = "ws_steps36",
): AuthenticatedControlPlaneSessionV2 {
  return {
    authenticatedAt: "2026-12-30T10:00:00.000Z",
    capabilities: [
      "chat.stream",
      "provider.configure",
      "memory.read",
      "memory.write",
    ],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "dev_steps36",
    expiresAt: "2099-01-01T00:00:00.000Z",
    processInstanceId: "proc_steps36",
    scope: {
      tenantId: "tenant_steps36",
      userId: "user_steps36",
      workspaceId,
    },
    sessionId: "sess_steps36",
    transport: "electron-ipc",
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-mem-steps36-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

async function collectChatEvents(
  runtime: FounderDesktopRuntime,
  prompt: string,
  options: {
    readonly conversationId?: string;
    readonly privacyMode?: "standard" | "incognito" | "vault";
  } = {},
) {
  const events: unknown[] = [];
  for await (const event of runtime.streamChat({
    ...(options.conversationId
      ? { conversationId: options.conversationId }
      : {}),
    ...(options.privacyMode ? { privacyMode: options.privacyMode } : {}),
    prompt,
    routeId: "ollama",
  })) {
    events.push(event);
  }
  return events;
}

function makeEchoOllamaAdapter(
  capturedPrompts: string[],
  customExtractor?: (request: ModelRequest) => string | undefined,
) {
  return mockAdapterFactory(async function* (request: ModelRequest) {
    const joined = request.messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    capturedPrompts.push(joined);
    const customText = customExtractor?.(request);
    const replyText = customText ?? "Noted.";
    yield {
      model: request.model,
      occurredAt: new Date().toISOString(),
      provider: "ollama",
      requestId: request.id,
      type: "response.started" as const,
    };
    yield {
      delta: { text: replyText, type: "text" as const },
      index: 0,
      requestId: request.id,
      type: "response.delta" as const,
    };
    yield {
      content: [{ text: replyText, type: "text" as const }],
      finishReason: "stop" as const,
      model: request.model,
      occurredAt: new Date().toISOString(),
      provider: "ollama",
      requestId: request.id,
      type: "response.completed" as const,
      usage: {
        completionTokens: 12,
        promptTokens: 50,
        totalTokens: 62,
      },
    };
  });
}

test("(2) 10-question recall keeps allergy included & prioritised in Owner Profile", async () => {
  await withTempDir(async (dir) => {
    const key = randomBytes(32);
    const localState = new LocalStateStore({
      databasePath: join(dir, "state.sqlite"),
      keyProvider: { getProfileKey: () => ({ key, keyId: "k1" }) },
      profileId: "p1",
    });
    try {
      const session = makeSession();
      const founderState = new FounderStateRepository(
        localState,
        session.scope,
      );
      const memory = founderState.loadMemory();
      const nowIso = "2026-12-30T10:00:00.000Z";
      const facts = [
        {
          pred: "user.allergy.penicillin",
          text: "You have a penicillin allergy.",
        },
        { pred: "user.pet.dog", text: "Your dog is called Biscuit." },
        { pred: "user.family.wife", text: "Your wife is called Jo." },
        { pred: "user.profile.region", text: "You live in York." },
        { pred: "user.work.employer", text: "You work at Nissan." },
      ];
      for (const [idx, fact] of facts.entries()) {
        memory.remember({
          access: { teamIds: [], ...session.scope },
          candidate: {
            category: "fact",
            confidence: 0.95,
            createdBy: "user",
            naturalLanguage: fact.text,
            object: fact.text,
            observedAt: nowIso,
            predicate: fact.pred,
            provenance: [
              {
                evidenceId: `ev_${idx}`,
                observedAt: nowIso,
                sourceType: "user_statement",
                trust: "explicit_user",
              },
            ],
            scope: {
              ownerUserId: session.scope.userId,
              scopeId: session.scope.userId,
              type: "user_private",
            },
            sensitivity: "internal",
          },
          contractVersion: "2026-08-11",
          mode: "explicit_remember",
        });
      }
      founderState.saveMemory(memory);

      const ctx = {
        runtime: {},
        state: {
          founderState,
          localEmbedder: new LocalSemanticEmbedder(),
          localState,
          now: () => Date.parse(nowIso),
          session,
        },
      } as unknown as FounderRuntimeContext;

      const gated = await rtLoadRelevanceGatedMemoryForTurn(ctx, {
        allowLocalOnly: false,
        prompt: "What medication should I avoid?",
      });
      const card = gated.synthesizeOwnerProfile(
        { teamIds: [], ...session.scope },
        nowIso,
      );
      assert.ok(card);
      assert.match(card.summary, /penicillin allergy/i);
      assert.equal(card.records[0]?.predicate, "user.allergy.penicillin");
    } finally {
      localState.close();
    }
  });
});

test("(3) 'I am a bit tired today' never changes a saved job fact", async () => {
  await withTempDir(async (dir) => {
    const captured: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: makeEchoOllamaAdapter(captured, (req) => {
          if (req.role === "extractor") {
            return JSON.stringify({ operations: [] });
          }
          return "Hope you get some rest!";
        }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
        encryption: mockEncryption,
      },
    );
    try {
      runtime.remember("I work at Nissan");
      await collectChatEvents(runtime, "I am a bit tired today", {
        conversationId: "conv_tired",
      });
      await runtime.flushPendingMemoryExtraction("conv_tired");
      const items = runtime.getMemoryState().items;
      assert.equal(items.length, 1);
      assert.match(items[0]!.text, /Nissan/);
    } finally {
      runtime.close();
    }
  });
});

test("(4) Cross-project recall: port 8472 agreed in Project A is found from Project B naming source chat", async () => {
  await withTempDir(async (dir) => {
    const key = randomBytes(32);
    const localState = new LocalStateStore({
      databasePath: join(dir, "state.sqlite"),
      keyProvider: { getProfileKey: () => ({ key, keyId: "k4" }) },
      profileId: "p4",
    });
    try {
      const scopeA = {
        tenantId: "tenant_steps36",
        userId: "user_steps36",
        workspaceId: "ws_steps36",
      };
      const repoA = new FounderStateRepository(
        localState,
        scopeA,
        undefined,
        "proj_a",
      );
      // New user default is true.
      assert.equal(repoA.loadCrossProjectRecallPreference(), true);

      const memory = repoA.loadMemory();
      const nowIso = "2026-12-30T10:00:00.000Z";
      memory.remember({
        access: { projectId: "proj_a", teamIds: [], ...scopeA },
        candidate: {
          category: "decision",
          confidence: 1,
          createdBy: "user",
          naturalLanguage: "The local proxy server listens on port 8472.",
          object: "port 8472",
          observedAt: nowIso,
          predicate: "project.proxy.port",
          projectId: "proj_a",
          provenance: [
            {
              evidenceId: "ev_port_8472",
              observedAt: nowIso,
              sourceConversationId: "conv_proj_a_ports",
              sourceConversationTitle: "Proxy setup",
              sourceType: "user_statement",
              trust: "explicit_user",
            },
          ],
          scope: {
            ownerUserId: scopeA.userId,
            scopeId: scopeA.workspaceId,
            type: "workspace_private",
          },
          sensitivity: "internal",
          sourceConversationId: "conv_proj_a_ports",
          sourceConversationTitle: "Proxy setup",
        },
        contractVersion: "2026-08-11",
        mode: "explicit_remember",
      });
      repoA.saveMemory(memory);

      const repoB = new FounderStateRepository(
        localState,
        scopeA,
        undefined,
        "proj_b",
      );
      const hits = repoB.loadMemory().search({
        access: { projectId: "proj_b", teamIds: [], ...scopeA },
        allowCrossProjectProjectFacts: repoB.loadCrossProjectRecallPreference(),
        asOf: nowIso,
        contractVersion: "2026-08-11",
        limit: 5,
        maxSensitivity: "internal",
        purpose: "assistant_context",
        query: "proxy port 8472",
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.record.projectId, "proj_a");
      assert.equal(hits[0]?.record.sourceConversationTitle, "Proxy setup");
    } finally {
      localState.close();
    }
  });
});

test("(5) Direct encrypted Mac<->Phone memory sync works without Cloud Sync in both directions", async (t) => {
  await withTempDir(async (dir) => {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: mockEncryption,
      },
    );
    const auth = await CompanionAuthStoreV1.create({
      vaultPath: join(dir, "companion-auth.enc"),
      encrypt: (buf) => buf,
      decrypt: (buf) => buf,
    });
    const bridge = createCompanionRuntimeBridge({
      approvalBroker: {
        listPending: () => [],
        resolve: () => undefined,
      } as unknown as Parameters<
        typeof createCompanionRuntimeBridge
      >[0]["approvalBroker"],
      cancelChat: () => false,
      getFounderRuntime: () => runtime,
      getScheduledTaskRuntime: () =>
        ({ list: () => [] }) as unknown as DesktopScheduledTaskRuntime,
      getWorkspaceRuntime: () =>
        ({
          codeWorkspaces: () => [],
          projectCatalogue: () => ({
            activeProjectId: "workspace_root",
            projects: [],
            revision: 1,
          }),
          workspaceCatalogue: () => ({
            activeWorkspaceId: "ws_steps36",
            revision: 1,
            workspaces: [],
          }),
        }) as unknown as DesktopWorkspaceRuntime,
      startChat: async () => {
        throw new Error("not used");
      },
    });
    const server = await CompanionServerV1.create({ auth, bridge, port: 0 });
    try {
      let port: number;
      try {
        port = await server.start();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip("Loopback TCP blocked in sandbox.");
          return;
        }
        throw err;
      }

      const pairing = auth.issuePairingSession(
        "https://teyrin-host.example.ts.net",
        "teyrin-mac",
      );
      const pairRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairingCode: pairing.payload.pairingCode,
          deviceName: "Pixel 9",
          platform: "android",
          appVersion: "1.0.0",
        }),
      });
      const { accessToken } = (await pairRes.json()) as {
        accessToken: string;
      };
      const headers = {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      };

      // Mac -> Phone
      runtime.remember("We've got a dog called Biscuit.");
      const getRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/memories/sync`,
        { headers },
      );
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as {
        contractVersion: string;
        items: { text: string; recordId: string }[];
      };
      assert.equal(getBody.contractVersion, "2026-08-30");
      assert.ok(getBody.items.some((i) => i.text.includes("Biscuit")));

      // Phone -> Mac
      const postRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/memories/sync`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            items: [
              {
                recordId: "phone_mem_1",
                text: "My wife is called Jo.",
                category: "fact",
                scope: "user_private",
                updatedAt: "2026-12-30T10:05:00.000Z",
                sourceConversationId: "conv_phone_1",
                sourceConversationTitle: "Family chat",
              },
            ],
          }),
        },
      );
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as { applied: number };
      assert.equal(postBody.applied, 1);
      assert.ok(
        runtime
          .getMemoryState()
          .items.some((i) => i.text.includes("My wife is called Jo")),
      );

      // Android Undo tombstone (deleted: true, text: "") deletes on Mac & never resurrects
      const tombstoneTime = new Date(Date.now() + 60_000).toISOString();
      const tombstoneRes = await fetch(
        `http://127.0.0.1:${port}/api/v1/memories/sync`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            items: [
              {
                recordId: "phone_mem_1",
                text: "",
                category: "fact",
                scope: "user_private",
                updatedAt: tombstoneTime,
                deleted: true,
                deletedAt: tombstoneTime,
              },
            ],
          }),
        },
      );
      assert.equal(tombstoneRes.status, 200);
      assert.equal(
        runtime
          .getMemoryState()
          .items.some((i) => i.text.includes("My wife is called Jo")),
        false,
      );
    } finally {
      await server.stop();
      runtime.close();
    }
  });
});

test("M3: completeInBackground allows signed-in claude-cli (haiku) & codex-cli (gpt-6-luna) for purpose='memory' only under safety gates", async () => {
  await withTempDir(async (dir) => {
    const cliCalls: {
      readonly providerId: string;
      readonly model: string;
      readonly webAllowed: boolean;
      readonly hasTools: boolean;
    }[] = [];

    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createLocalCliAdapter: ({
          allowNativeWebSearch,
          policy,
          providerId,
        }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct" as const,
          },
          stream: async function* (request: ModelRequest) {
            cliCalls.push({
              providerId,
              model: request.model,
              webAllowed: allowNativeWebSearch?.(request) ?? false,
              hasTools: Boolean(request.tools && request.tools.length > 0),
            });
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: providerId,
              requestId: request.id,
              type: "response.started" as const,
            };
            yield {
              content: [{ text: '{"operations":[]}', type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: providerId,
              requestId: request.id,
              type: "response.completed" as const,
              usage: { completionTokens: 5, promptTokens: 10, totalTokens: 15 },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            binaryPath: "/usr/local/bin/claude",
            command: "claude",
            displayName: "Claude (Subscription)",
            id: "claude-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              { id: "haiku", label: "Claude Haiku", tier: "fast" },
              { id: "sonnet", label: "Claude Sonnet", tier: "strong" },
            ],
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: mockEncryption,
      },
    );
    try {
      const ok = await runtime.completeInBackground({
        classification: "internal",
        maxCompletionTokens: 200,
        purpose: "memory",
        system: "Extract",
        user: "I live in York now",
      });
      assert.ok(ok);
      assert.equal(cliCalls.length, 1);
      assert.equal(cliCalls[0]?.providerId, "claude-cli");
      assert.equal(cliCalls[0]?.model, "haiku");
      assert.equal(cliCalls[0]?.webAllowed, false);
      assert.equal(cliCalls[0]?.hasTools, false);

      // Blocked when googleWorkspaceIsolated, localOnly, confidential, or automaticMemoryPreference === "off"
      assert.equal(
        await runtime.completeInBackground({
          classification: "internal",
          googleWorkspaceIsolated: true,
          maxCompletionTokens: 200,
          purpose: "memory",
          system: "Extract",
          user: "I live in York now",
        }),
        undefined,
      );
      assert.equal(
        await runtime.completeInBackground({
          classification: "internal",
          localOnly: true,
          maxCompletionTokens: 200,
          purpose: "memory",
          system: "Extract",
          user: "I live in York now",
        }),
        undefined,
      );
      assert.equal(
        await runtime.completeInBackground({
          classification: "confidential",
          maxCompletionTokens: 200,
          purpose: "memory",
          system: "Extract",
          user: "I live in York now",
        }),
        undefined,
      );
      runtime.setAutomaticMemoryPreference("off");
      assert.equal(
        await runtime.completeInBackground({
          classification: "internal",
          maxCompletionTokens: 200,
          purpose: "memory",
          system: "Extract",
          user: "I live in York now",
        }),
        undefined,
      );

      // A specialist the owner asks uses their plan, whatever memory is set to,
      // but never for Google, confidential or local-only work.
      const asked = {
        classification: "internal",
        maxCompletionTokens: 200,
        ownPlan: true,
        purpose: "checkpoint",
        system: "You are a chief of staff.",
        user: "What comes first today?",
      } as const;
      assert.ok(await runtime.completeInBackground(asked));
      assert.equal(cliCalls.at(-1)?.model, "sonnet");
      const before = cliCalls.length;
      for (const kept of [
        { googleWorkspaceIsolated: true },
        { classification: "confidential" },
        { localOnly: true },
        { ownPlan: false },
      ] as const) {
        assert.equal(
          await runtime.completeInBackground({ ...asked, ...kept }),
          undefined,
        );
      }

      // Asked by the owner it answers; set off by itself it never uses Claude.
      const agent = runtime.persistentAgents.create({
        name: "Chief of Staff",
        roleTemplate: "chief_of_staff",
      });
      const attended = await runtime.persistentAgents.run(
        agent.id,
        "What comes first today?",
      );
      assert.equal(attended.activity.status, "completed");
      assert.equal(cliCalls.length, before + 1);
      const alone = await runtime.persistentAgents.run(
        agent.id,
        "What comes first today?",
        { unattended: true },
      );
      assert.match(alone.blockedReason ?? "", /never used in automations/u);
      assert.equal(cliCalls.length, before + 1);
      runtime.setSubscriptionCliGuardrail(false);
      const allowed = await runtime.persistentAgents.run(
        agent.id,
        "What comes first today?",
        { unattended: true },
      );
      // Allowing plans opens ChatGPT and Gemini, never Claude.
      assert.equal(allowed.activity.status, "blocked");
      assert.equal(cliCalls.length, before + 1);
    } finally {
      runtime.close();
    }
  });
});

test("(6) & (7) General question keeps Step 2 restraint and search privacy instructions intact", async () => {
  await withTempDir(async (dir) => {
    const captured: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: makeEchoOllamaAdapter(captured),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
        encryption: mockEncryption,
      },
    );
    try {
      runtime.remember("I have a penicillin allergy.");
      await collectChatEvents(runtime, "What is the capital of Peru?", {
        conversationId: "conv_peru",
      });
      const promptSent = captured.join("\n");
      assert.match(
        promptSent,
        /do not mention personal facts on general knowledge questions/i,
      );
      assert.match(
        promptSent,
        /never put personal names, savings or financial figures, or other private details into any web search query, and leave allergies, medicines and health conditions out of search queries altogether/i,
      );
    } finally {
      runtime.close();
    }
  });
});

test("(8) Private/Incognito/Vault/Google-isolated chats never save memories", async () => {
  await withTempDir(async (dir) => {
    const captured: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: makeEchoOllamaAdapter(captured),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
        encryption: mockEncryption,
      },
    );
    try {
      await collectChatEvents(
        runtime,
        "Remember that we've got a dog called Biscuit.",
        {
          conversationId: "incog_private_1",
          privacyMode: "incognito",
        },
      );
      await runtime.flushPendingMemoryExtraction();
      assert.equal(runtime.getMemoryState().items.length, 0);
      assert.equal(runtime.listPendingSensitiveMemories().length, 0);
    } finally {
      runtime.close();
    }
  });
});

test("(9) 'We've got a dog called Biscuit' auto-saves; Undo deletes & suppresses re-save from same message", async () => {
  await withTempDir(async (dir) => {
    const captured: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: makeEchoOllamaAdapter(captured, (req) => {
          if (req.role === "extractor") {
            return JSON.stringify({
              operations: [
                {
                  action: "ADD",
                  text: "We've got a dog called Biscuit.",
                  category: "fact",
                  scopeHint: "user_private",
                },
              ],
            });
          }
          return "Lovely name!";
        }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
        encryption: mockEncryption,
      },
    );
    try {
      const msg = "We've got a dog called Biscuit.";
      const messageHash = createHash("sha256")
        .update(msg.trim().toLowerCase(), "utf8")
        .digest("hex")
        .slice(0, 32);

      await collectChatEvents(runtime, msg, { conversationId: "conv_dog" });
      await runtime.flushPendingMemoryExtraction("conv_dog");
      const saved = runtime
        .getMemoryState()
        .items.find((i) => i.text.includes("Biscuit"));
      assert.ok(saved, "Expected Biscuit to auto-save");

      const undoRes = runtime.undoMemory({
        recordId: saved.id,
        conversationId: "conv_dog",
        messageHash,
      });
      assert.equal(undoRes.deletedId, saved.id);
      assert.equal(
        runtime.getMemoryState().items.some((i) => i.id === saved.id),
        false,
      );

      // Sending the exact same message in the same conversation must NOT re-save.
      await collectChatEvents(runtime, msg, { conversationId: "conv_dog" });
      await runtime.flushPendingMemoryExtraction("conv_dog");
      assert.equal(
        runtime.getMemoryState().items.some((i) => i.text.includes("Biscuit")),
        false,
      );
    } finally {
      runtime.close();
    }
  });
});

test("(10) Undoing 'I live in York now' restores 'You live in Leeds.'", async () => {
  await withTempDir(async (dir) => {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: mockEncryption,
      },
    );
    try {
      runtime.remember("You live in Leeds.");
      const leeds = runtime
        .getMemoryState()
        .items.find((i) => i.text.includes("Leeds"))!;
      assert.equal(leeds.status, "active");

      runtime.remember("I live in York now.");
      const stateAfterMove = runtime.getMemoryState();
      const york = stateAfterMove.items.find((i) => i.text.includes("York"))!;
      assert.equal(york.status, "active");
      assert.equal(
        stateAfterMove.items.find((i) => i.id === leeds.id)?.status,
        "superseded",
      );

      const undoRes = runtime.undoMemory({ recordId: york.id });
      assert.equal(undoRes.deletedId, york.id);
      assert.deepEqual(undoRes.restoredIds, [leeds.id]);
      const finalItems = undoRes.memoryState.items;
      assert.equal(
        finalItems.some((i) => i.id === york.id),
        false,
      );
      assert.equal(finalItems.find((i) => i.id === leeds.id)?.status, "active");
    } finally {
      runtime.close();
    }
  });
});

test("(11) Sensitive facts ('type 1 diabetic', 'daughter is allergic to nuts') stay out of SQLite & prompts until accepted; 'No' stores zero rows", async () => {
  await withTempDir(async (dir) => {
    const captured: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      makeSession(),
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: makeEchoOllamaAdapter(captured, (req) => {
          if (req.role === "extractor") {
            return JSON.stringify({
              operations: [
                {
                  action: "ADD",
                  text: "I'm a type 1 diabetic",
                  category: "fact",
                  scopeHint: "user_private",
                },
                {
                  action: "ADD",
                  text: "My daughter is allergic to nuts",
                  category: "fact",
                  scopeHint: "user_private",
                },
              ],
            });
          }
          return "Okay.";
        }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => MOCK_OLLAMA_MODELS,
        encryption: mockEncryption,
      },
    );
    try {
      await collectChatEvents(
        runtime,
        "I'm a type 1 diabetic and my daughter is allergic to nuts",
        { conversationId: "conv_sens" },
      );
      await runtime.flushPendingMemoryExtraction("conv_sens");

      // Zero persisted rows in SQLite / MemoryEngine before user accepts!
      assert.equal(runtime.getMemoryState().items.length, 0);
      const pending = runtime.listPendingSensitiveMemories();
      assert.equal(pending.length, 2);

      // Not injected as saved memory into subsequent prompts while still pending.
      captured.length = 0;
      await collectChatEvents(runtime, "What's a good snack?", {
        conversationId: "conv_sens_2",
      });
      const memoryBlocks = captured
        .join("\n")
        .split("\n")
        .filter(
          (line) =>
            line.includes("Core Owner Profile") ||
            line.includes("A remembered fact"),
        )
        .join("\n");
      assert.equal(/diabetic|allergic to nuts/i.test(memoryBlocks), false);

      // Dismiss one ("No") -> zero rows stored!
      const diabeticPending = pending.find((p) => p.text.includes("diabetic"))!;
      const allergyPending = pending.find((p) => p.text.includes("nuts"))!;
      runtime.respondPendingMemory({
        pendingId: diabeticPending.pendingId,
        decision: "dismiss",
      });
      assert.equal(runtime.getMemoryState().items.length, 0);

      // Accept the other ("Remember") -> persisted as active!
      const accepted = runtime.respondPendingMemory({
        pendingId: allergyPending.pendingId,
        decision: "accept",
      });
      assert.ok(accepted.recordId);
      assert.equal(runtime.getMemoryState().items.length, 1);
      assert.match(
        runtime.getMemoryState().items[0]!.text,
        /allergic to nuts/i,
      );
    } finally {
      runtime.close();
    }
  });
});
