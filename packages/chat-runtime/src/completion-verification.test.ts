import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  AgentHookRegistryV1,
  DesktopChatRuntime,
  createFixtureChatLoopPolicyV1,
  type ChatLoopCompletionResultV1,
  type ChatProviderFabric,
  type StopHookContextV1,
} from "./index.js";

const scope = {
  tenantId: "tenant_h2",
  userId: "user_h2",
  workspaceId: "workspace_h2",
};

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T08:00:00.000Z",
  capabilities: ["chat.stream"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_h2",
  expiresAt: "2099-12-01T08:00:00.000Z",
  processInstanceId: "process_h2",
  scope,
  sessionId: "session_h2",
  transport: "electron-ipc",
};

const NOW_ISO = "2026-12-01T08:00:00.000Z";
const NOW = new Date(NOW_ISO);

function createTestStore(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), `teyrin-h2-${prefix}-`));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "h2-key" }) },
    profileId: "founder-h2",
  });
  return {
    founderState: new FounderStateRepository(state, scope),
    state,
    taskEvents: new TransactionalTaskEventStoreV2(state),
  };
}

function routeFor(model = "h2-model", provider = "h2-provider") {
  return {
    identityDigest: createHash("sha256")
      .update(`${provider}:${model}`)
      .digest("hex"),
    model,
    profileId: `profile_${model}`,
    provider,
    reason: "H2 test route.",
  };
}

function makeInput(
  suffix: string,
  prompt = "Fix the broken parser.",
): AuthenticatedDesktopChatRequestV2 {
  return {
    idempotencyKey: `idem_${suffix}`,
    inputClassification: "internal",
    request: {
      contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
      conversationId: `conv_${suffix}`,
      modelRoute: "auto",
      prompt,
    },
    session,
    taskId: `task_${suffix}`,
  };
}

function finalTextEvents(request: ModelRequest, text: string): ModelEvent[] {
  return [
    {
      model: request.model,
      occurredAt: NOW_ISO,
      provider: "test-provider",
      requestId: request.id,
      type: "response.started",
    },
    {
      delta: { text, type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    },
    {
      content: [{ text, type: "text" }],
      finishReason: "stop",
      model: request.model,
      occurredAt: NOW_ISO,
      provider: "test-provider",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 10, promptTokens: 30, totalTokens: 40 },
    },
  ];
}

const dummyStopContext: StopHookContextV1 = {
  classification: "internal",
  conversationId: "conv_hook_unit",
  finalText: "Done",
  round: 1,
  runId: "loop_hook_unit",
  taskId: "task_hook_unit",
  toolCalls: 0,
  usage: { completionTokens: 10, promptTokens: 30, totalTokens: 40 },
};

test("AgentHookRegistryV1.runStop preserves verificationStatus on continue and handles incomplete", async () => {
  const registryContinue = new AgentHookRegistryV1({
    stop: [
      () => ({
        action: "continue",
        reason: "  Run tests after edit.  ",
        verificationStatus: "needs_verification",
      }),
    ],
  });
  const continueDecision = await registryContinue.runStop(dummyStopContext);
  assert.deepEqual(continueDecision, {
    action: "continue",
    reason: "Run tests after edit.",
    verificationStatus: "needs_verification",
  });

  const registryContinuePlain = new AgentHookRegistryV1({
    stop: [() => ({ action: "continue", reason: "Need another check." })],
  });
  const plainDecision = await registryContinuePlain.runStop(dummyStopContext);
  assert.deepEqual(plainDecision, {
    action: "continue",
    reason: "Need another check.",
  });
  assert.equal("verificationStatus" in plainDecision, false);

  const registryIncomplete = new AgentHookRegistryV1({
    stop: [
      () => ({
        action: "incomplete",
        reason: "   ",
        verificationStatus: "incomplete",
      }),
    ],
  });
  const incompleteDecision = await registryIncomplete.runStop(dummyStopContext);
  assert.deepEqual(incompleteDecision, {
    action: "incomplete",
    reason: "Final check hook marked this run incomplete.",
    verificationStatus: "incomplete",
  });
});

test("DesktopChatRuntime records verificationStatus and verificationReason when Stop hook continuations are exhausted", async () => {
  const { founderState, state, taskEvents } = createTestStore("exhausted");
  const policy = createFixtureChatLoopPolicyV1({ localState: state });

  const hookContexts: StopHookContextV1[] = [];
  const hooks = new AgentHookRegistryV1({
    stop: [
      (context) => {
        hookContexts.push(context);
        return {
          action: "continue",
          reason: "No post-edit tests were run.",
          verificationStatus: "needs_verification",
        };
      },
    ],
  });

  let modelCalls = 0;
  const providerFabric: ChatProviderFabric = {
    async *stream(request) {
      modelCalls += 1;
      for (const event of finalTextEvents(request, `Attempt ${modelCalls}`)) {
        yield event;
      }
    },
  };

  const completionCallbacks: ChatLoopCompletionResultV1[] = [];
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks,
    now: () => NOW,
    onCompletion: (result) => {
      completionCallbacks.push(result);
    },
    providerFabric,
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  let sawCompleted = false;
  let statusAtCompletedEvent: string | undefined;
  for await (const event of runtime.stream(makeInput("exhausted_1"))) {
    if (event.type === "chat.completed") {
      sawCompleted = true;
      statusAtCompletedEvent = runtime.lastVerificationStatus;
    }
  }

  assert.equal(sawCompleted, true);
  assert.equal(modelCalls, 3);
  assert.deepEqual(
    hookContexts.map((c) => c.stopHookContinuations),
    [0, 1, 2],
  );
  assert.equal(statusAtCompletedEvent, "needs_verification");
  assert.equal(runtime.lastVerificationStatus, "needs_verification");
  assert.equal(runtime.lastVerificationReason, "No post-edit tests were run.");
  assert.equal(runtime.lastCompletionResult?.status, "incomplete");
  assert.equal(completionCallbacks.length, 1);
  assert.equal(
    completionCallbacks[0]?.verificationStatus,
    "needs_verification",
  );
  assert.equal(
    completionCallbacks[0]?.verificationReason,
    "No post-edit tests were run.",
  );
  state.close();
});

test("DesktopChatRuntime stops immediately on Stop hook action: incomplete and resets verification state on a later verified run", async () => {
  const { founderState, state, taskEvents } = createTestStore("incomplete");
  const policy = createFixtureChatLoopPolicyV1({ localState: state });

  let blockAsIncomplete = true;
  const hooks = new AgentHookRegistryV1({
    stop: [
      () =>
        blockAsIncomplete
          ? {
              action: "incomplete",
              reason: "Required edits were not applied.",
              verificationStatus: "incomplete",
            }
          : { action: "allow" },
    ],
  });

  let modelCalls = 0;
  const runtime = new DesktopChatRuntime({
    chatLoopPolicy: policy,
    founderState,
    hooks,
    now: () => NOW,
    providerFabric: {
      async *stream(request) {
        modelCalls += 1;
        for (const event of finalTextEvents(request, "Done")) {
          yield event;
        }
      },
    },
    resolveModelRoute: () => routeFor(),
    taskEvents,
  });

  for await (const event of runtime.stream(makeInput("incomplete_1"))) {
    void event;
  }

  assert.equal(modelCalls, 1);
  assert.equal(runtime.lastCompletionResult?.status, "incomplete");
  assert.equal(runtime.lastVerificationStatus, "incomplete");
  assert.equal(
    runtime.lastVerificationReason,
    "Required edits were not applied.",
  );

  // Subsequent verified run on the same runtime clears prior incomplete metadata.
  blockAsIncomplete = false;
  for await (const event of runtime.stream(makeInput("verified_2"))) {
    void event;
  }

  assert.equal(modelCalls, 2);
  assert.equal(runtime.lastCompletionResult?.status, "completed");
  assert.equal(runtime.lastVerificationStatus, undefined);
  assert.equal(runtime.lastVerificationReason, undefined);
  state.close();
});
