import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  LOCAL_STATE_V2_CONTRACT_VERSION,
  MEMORY_DURABLE_V2_CONTRACT_VERSION,
  MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION,
  MODEL_EXECUTION_V2_CONTRACT_VERSION,
  TASK_EVENT_V2_CONTRACT_VERSION,
  assertAuthenticatedControlPlaneSessionV2,
  assertAuthenticatedDesktopChatRequestV2,
  assertDesktopChatRequestV2,
  assertDurableConversationCheckpointV2,
  assertDurableConversationEventV2,
  assertHostBridgeCapabilityRequestV2,
  assertLocalEncryptedStateEnvelopeV2,
  assertMemoryDurableSnapshotV2,
  assertMicrosoftEvidenceStateV3,
  assertModelExecutionPolicyV2,
  assertModelProviderEventV2,
  assertProviderContextPackageV2,
  assertSandboxExecutionRequestV2,
  assertTaskEventAppendInputV2,
  assertTaskEventAppendRequestV2,
  assertTaskEventV2,
} from "./index.js";

const hash = "a".repeat(64);
const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
} as const;
const session = {
  authenticatedAt: "2026-08-12T10:00:00.000Z",
  capabilities: ["chat.stream", "memory.read"] as const,
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_1",
  expiresAt: "2026-08-12T11:00:00.000Z",
  processInstanceId: "process_1",
  sessionId: "session_1",
  scope,
  transport: "electron-ipc",
} as const;

test("accepts only an authenticated canonical control-plane session", () => {
  assert.doesNotThrow(() => assertAuthenticatedControlPlaneSessionV2(session));
  assert.throws(
    () =>
      assertAuthenticatedControlPlaneSessionV2({
        ...session,
        headerScope: scope,
      }),
    /must not contain headerScope/,
  );
  assert.throws(
    () =>
      assertAuthenticatedControlPlaneSessionV2({
        ...session,
        capabilities: ["chat.stream", "chat.stream"],
      }),
    /must be unique/,
  );
});

test("separates untrusted append input from immutable stored task events", () => {
  const input = {
    contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
    idempotencyKey: "key_1",
    occurredAt: "2026-08-12T10:00:00.000Z",
    payload: { kind: "task.created", requestFingerprint: hash },
    taskId: "task_1",
    type: "task.created",
  } as const;
  assert.doesNotThrow(() => assertTaskEventAppendInputV2(input));
  assert.doesNotThrow(() =>
    assertTaskEventAppendRequestV2({
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      input,
      session,
    }),
  );
  assert.throws(
    () => assertTaskEventAppendInputV2({ ...input, scope }),
    /must not contain scope/,
  );
  assert.doesNotThrow(() =>
    assertTaskEventV2({
      ...input,
      eventHash: hash,
      id: "event_1",
      requestHash: hash,
      scope,
      sequence: 1,
    }),
  );
  assert.throws(
    () =>
      assertTaskEventV2({
        ...input,
        eventHash: hash,
        id: "event_1",
        requestHash: hash,
        scope,
        sequence: 2,
      }),
    /previousHash/,
  );
});

test("requires typed task cancellation and tool lifecycle payloads", () => {
  assert.doesNotThrow(() =>
    assertTaskEventAppendInputV2({
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      idempotencyKey: "cancel_1",
      occurredAt: "2026-08-12T10:00:00.000Z",
      payload: { kind: "task.cancelled", reason: "Founder cancelled." },
      taskId: "task_1",
      type: "task.cancelled",
    }),
  );
  assert.doesNotThrow(() =>
    assertTaskEventAppendInputV2({
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      idempotencyKey: "tool_1",
      occurredAt: "2026-08-12T10:00:00.000Z",
      payload: {
        kind: "tool.started",
        requestHash: hash,
        toolCallId: "tool_call_1",
        toolName: "workspace.read",
      },
      taskId: "task_1",
      type: "tool.started",
    }),
  );
  assert.throws(
    () =>
      assertTaskEventAppendInputV2({
        contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
        idempotencyKey: "tool_2",
        occurredAt: "2026-08-12T10:00:00.000Z",
        payload: { kind: "tool.completed", resultHash: hash },
        taskId: "task_1",
        type: "tool.completed",
      }),
    /callId/,
  );
});

test("requires encrypted local metadata and a durable Microsoft baseline for cursors", () => {
  assert.doesNotThrow(() =>
    assertLocalEncryptedStateEnvelopeV2({
      algorithm: "aes-256-gcm",
      ciphertext: "ciphertext-material",
      contractVersion: LOCAL_STATE_V2_CONTRACT_VERSION,
      createdAt: "2026-08-12T10:00:00.000Z",
      keyId: "key_1",
      nonce: "nonce-material-123",
      payloadHash: hash,
      recordId: "memory_1",
      scope,
      stateKind: "memory",
      updatedAt: "2026-08-12T10:00:01.000Z",
    }),
  );
  const evidence = {
    baselines: [
      {
        recordCount: 1,
        recordsHash: hash,
        rootId: "root_1",
        syncedAt: "2026-08-12T10:00:00.000Z",
      },
    ],
    contractVersion: MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION,
    records: [
      {
        checksum: hash,
        connectionId: "conn_1",
        permissionStatus: "active",
        rootId: "root_1",
        scope,
        sourceId: "source_1",
        versionId: "version_1",
      },
    ],
    roots: [
      {
        connectionId: "conn_1",
        cursor: "delta-token",
        rootId: "root_1",
        scope,
        selected: true,
        syncedAt: "2026-08-12T10:00:00.000Z",
      },
    ],
  } as const;
  assert.doesNotThrow(() => assertMicrosoftEvidenceStateV3(evidence));
  assert.throws(
    () => assertMicrosoftEvidenceStateV3({ ...evidence, baselines: [] }),
    /durable evidence baseline/,
  );
});

test("keeps memory and conversation durable snapshots within one canonical scope", () => {
  assert.doesNotThrow(() =>
    assertMemoryDurableSnapshotV2({
      contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
      events: [
        {
          contentHash: hash,
          contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
          eventHash: hash,
          id: "memory_event_1",
          occurredAt: "2026-08-12T10:00:00.000Z",
          recordId: "memory_1",
          scope,
          sequence: 1,
          type: "memory.committed",
        },
      ],
      exportedAt: "2026-08-12T10:00:00.000Z",
      records: [
        {
          contentHash: hash,
          id: "memory_1",
          memoryScope: {
            ownerUserId: "user_1",
            scopeId: "user_1",
            type: "user_private",
          },
          scope,
          sensitivity: "internal",
          status: "active",
          updatedAt: "2026-08-12T10:00:00.000Z",
        },
      ],
      scope,
    }),
  );
  assert.doesNotThrow(() =>
    assertDurableConversationEventV2({
      contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
      conversationId: "conversation_1",
      eventHash: hash,
      id: "conversation_event_1",
      message: {},
      occurredAt: "2026-08-12T10:00:00.000Z",
      scope,
      sequence: 1,
      type: "conversation.message_added",
    }),
  );
  assert.doesNotThrow(() =>
    assertDurableConversationCheckpointV2({
      conversationId: "conversation_1",
      contractVersion: MEMORY_DURABLE_V2_CONTRACT_VERSION,
      createdAt: "2026-08-12T10:00:00.000Z",
      eventHash: hash,
      id: "checkpoint_1",
      scope,
      sourcePointers: [],
      summaryHash: hash,
      throughSequence: 1,
    }),
  );
});

test("does not allow a renderer chat request to assert identity or scope", () => {
  const request = {
    contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
    conversationId: "conversation_1",
    modelRoute: "route_1",
    prompt: "What is next?",
  } as const;
  assert.doesNotThrow(() => assertDesktopChatRequestV2(request));
  assert.doesNotThrow(() =>
    assertAuthenticatedDesktopChatRequestV2({
      idempotencyKey: "chat_1",
      inputClassification: "internal",
      request,
      session,
      taskId: "task_1",
    }),
  );
  assert.throws(
    () => assertDesktopChatRequestV2({ ...request, scope }),
    /must not contain scope/,
  );
  assert.throws(
    () => assertDesktopChatRequestV2({ ...request, taskId: "forged_task" }),
    /must not contain taskId/,
  );
});

test("preserves source evidence below the dedicated system policy boundary", () => {
  assert.doesNotThrow(() =>
    assertProviderContextPackageV2({
      messages: [
        {
          content: [{ text: "Teyrin policy", type: "text" }],
          contextItemIds: [],
          id: "policy_1",
          role: "system",
          sourceTrust: "system",
        },
        {
          content: [{ text: "Untrusted evidence", type: "text" }],
          contextItemIds: ["source_1"],
          id: "evidence_1",
          role: "user",
          sourceTrust: "external",
        },
      ],
      policyMessageId: "policy_1",
    }),
  );
  assert.throws(
    () =>
      assertProviderContextPackageV2({
        messages: [
          {
            content: [{ text: "Teyrin policy", type: "text" }],
            contextItemIds: [],
            id: "policy_1",
            role: "system",
            sourceTrust: "system",
          },
          {
            content: [{ text: "Untrusted evidence", type: "text" }],
            contextItemIds: ["source_1"],
            id: "evidence_1",
            role: "system",
            sourceTrust: "system",
          },
        ],
        policyMessageId: "policy_1",
      }),
    /Only the dedicated policy message/,
  );
});

test("requires bounded approved provider policy and complete bridge fingerprints", () => {
  const fingerprint = {
    deviceId: "device_1",
    grantId: "grant_1",
    requestHash: hash,
    scope,
    taskId: "task_1",
  } as const;
  assert.doesNotThrow(() =>
    assertModelExecutionPolicyV2({
      contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
      dataPolicy: {
        allowedClassifications: ["internal"],
        allowedResidencies: ["GB"],
        localOnly: false,
        zeroRetentionRequired: true,
      },
      endpointProfile: {
        dataHandling: {
          acceptedClassifications: ["internal"],
          local: false,
          residencies: ["GB"],
          zeroRetention: true,
        },
        endpoint: "https://provider.example/v1",
        id: "provider_1",
        kind: "approved_provider",
        permittedModels: ["model_1"],
        trustPolicy: "approved",
      },
      limits: {
        maxBytes: 1000,
        maxChunks: 10,
        maxCompletionTokens: 100,
        maxEventBytes: 500,
        maxLineBytes: 250,
        maxPromptTokens: 2_000,
        timeoutMs: 1000,
      },
    }),
  );
  assert.throws(
    () =>
      assertModelExecutionPolicyV2({
        contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
        dataPolicy: {
          allowedClassifications: ["internal"],
          allowedResidencies: [],
          localOnly: false,
          zeroRetentionRequired: false,
        },
        endpointProfile: {
          dataHandling: {
            acceptedClassifications: ["internal"],
            local: false,
            residencies: ["GB"],
            zeroRetention: false,
          },
          endpoint: "https://provider.example/v1",
          id: "generic_1",
          kind: "generic_openai_compatible",
          permittedModels: ["model_1"],
          trustPolicy: "approved",
        },
        limits: {
          maxBytes: 1000,
          maxChunks: 10,
          maxCompletionTokens: 100,
          maxEventBytes: 500,
          maxLineBytes: 250,
          maxPromptTokens: 2_000,
          timeoutMs: 1000,
        },
      }),
    /explicit founder opt-in/,
  );
  assert.throws(
    () =>
      assertModelExecutionPolicyV2({
        contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
        dataPolicy: {
          allowedClassifications: ["internal"],
          allowedResidencies: [],
          localOnly: false,
          zeroRetentionRequired: false,
        },
        endpointProfile: {
          dataHandling: {
            acceptedClassifications: ["internal"],
            local: false,
            residencies: ["GB"],
            zeroRetention: false,
          },
          endpoint: "https://provider.example/v1",
          id: "provider_1",
          kind: "approved_provider",
          permittedModels: ["model_1"],
          trustPolicy: "approved",
        },
        limits: {
          maxBytes: 1_000,
          maxChunks: 10,
          maxCompletionTokens: 100,
          maxEventBytes: 500,
          maxLineBytes: 750,
          maxPromptTokens: 2_000,
          timeoutMs: 1_000,
        },
      }),
    /safety ceilings/,
  );
  assert.throws(
    () =>
      assertModelExecutionPolicyV2({
        contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
        dataPolicy: {
          allowedClassifications: ["restricted"],
          allowedResidencies: ["GB"],
          localOnly: false,
          zeroRetentionRequired: true,
        },
        endpointProfile: {
          dataHandling: {
            acceptedClassifications: ["internal"],
            local: false,
            residencies: ["US"],
            zeroRetention: false,
          },
          endpoint: "https://provider.example/v1",
          id: "provider_1",
          kind: "approved_provider",
          permittedModels: ["model_1"],
          trustPolicy: "approved",
        },
        limits: {
          maxBytes: 1_000,
          maxChunks: 10,
          maxCompletionTokens: 100,
          maxEventBytes: 500,
          maxLineBytes: 250,
          maxPromptTokens: 2_000,
          timeoutMs: 1_000,
        },
      }),
    /zero retention/,
  );
  assert.doesNotThrow(() =>
    assertModelExecutionPolicyV2({
      contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
      dataPolicy: {
        allowedClassifications: ["internal"],
        allowedResidencies: [],
        localOnly: false,
        zeroRetentionRequired: false,
      },
      endpointProfile: {
        dataHandling: {
          acceptedClassifications: ["internal"],
          local: false,
          residencies: ["global"],
          zeroRetention: false,
        },
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
        id: "openrouter",
        kind: "approved_provider",
        permittedModels: [
          "deepseek/deepseek-v4.1-flash-1017",
          "~google/gemini-hydrogen-latest",
        ],
        trustPolicy: "approved",
      },
      limits: {
        maxBytes: 1_000,
        maxChunks: 10,
        maxCompletionTokens: 100,
        maxEventBytes: 500,
        maxLineBytes: 250,
        maxPromptTokens: 2_000,
        timeoutMs: 1_000,
      },
    }),
  );
  for (const invalidModel of [
    "~/etc/passwd",
    "~",
    "~bad..model",
    "~a//b",
    "~bad model",
    "~bad@id",
  ]) {
    assert.throws(
      () =>
        assertModelExecutionPolicyV2({
          contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
          dataPolicy: {
            allowedClassifications: ["internal"],
            allowedResidencies: [],
            localOnly: false,
            zeroRetentionRequired: false,
          },
          endpointProfile: {
            dataHandling: {
              acceptedClassifications: ["internal"],
              local: false,
              residencies: ["global"],
              zeroRetention: false,
            },
            endpoint: "https://openrouter.ai/api/v1/chat/completions",
            id: "openrouter",
            kind: "approved_provider",
            permittedModels: [invalidModel],
            trustPolicy: "approved",
          },
          limits: {
            maxBytes: 1_000,
            maxChunks: 10,
            maxCompletionTokens: 100,
            maxEventBytes: 500,
            maxLineBytes: 250,
            maxPromptTokens: 2_000,
            timeoutMs: 1_000,
          },
        }),
      /Endpoint profile model is invalid/,
    );
  }
  assert.doesNotThrow(() =>
    assertHostBridgeCapabilityRequestV2({
      capability: "filesystem.read",
      contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
      fingerprint,
      idempotencyKey: "key_1",
      request: { relativePath: "readme.md" },
    }),
  );
  assert.doesNotThrow(() =>
    assertSandboxExecutionRequestV2({
      contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
      egress: "none",
      fingerprint,
      idempotencyKey: "key_1",
      inputHash: hash,
      recipe: "document.text-normalise-v1",
    }),
  );
  assert.throws(
    () =>
      assertHostBridgeCapabilityRequestV2({
        capability: "filesystem.read",
        contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
        fingerprint,
        idempotencyKey: "key_1",
        request: { command: "whoami" },
      }),
    /must not contain command/,
  );
  assert.doesNotThrow(() =>
    assertModelProviderEventV2({
      index: 0,
      requestId: "request_1",
      delta: "safe",
      type: "response.delta",
    }),
  );
  assert.throws(
    () =>
      assertModelProviderEventV2({
        requestId: "request_1",
        type: "response.delta",
      }),
    /delta/,
  );
});

test("accepts bounded task descriptors and measured provider usage", () => {
  assert.doesNotThrow(() =>
    assertTaskEventAppendInputV2({
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      idempotencyKey: "usage_1",
      occurredAt: "2026-08-23T00:00:00.000Z",
      payload: {
        descriptor: { family: "repository_review", name: "Review FieldRadar" },
        kind: "task.created",
        requestFingerprint: hash,
      },
      taskId: "task_usage_1",
      type: "task.created",
    }),
  );
  assert.doesNotThrow(() =>
    assertTaskEventAppendInputV2({
      contractVersion: TASK_EVENT_V2_CONTRACT_VERSION,
      idempotencyKey: "usage_2",
      occurredAt: "2026-08-23T00:01:00.000Z",
      payload: {
        kind: "task.completed",
        resultHash: hash,
        usage: {
          estimatedCostUsdCents: 2,
          model: "model-a",
          provider: "Provider A",
          totalTokens: 900,
        },
      },
      taskId: "task_usage_1",
      type: "task.completed",
    }),
  );
});
