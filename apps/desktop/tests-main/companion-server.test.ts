import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import type { FounderPrincipalStateStore } from "@teyrin/founder-state";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";
import { ProjectCatalogueRepository } from "@teyrin/workspace-catalogue";

import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import type { CodeWorkspaceV1 } from "../src/main/code-workspaces.js";
import { CompanionAuthStoreV1 } from "../src/main/companion-auth.js";
import {
  assertCompanionCodeWorkspace,
  assertCompanionProject,
  type CompanionBridgeDependenciesV1,
  companionMayCancelRun,
  createCompanionRuntimeBridge,
  EphemeralIncognitoAttachmentStoreV1,
  EPHEMERAL_INCOGNITO_ATTACHMENT_TTL_MS,
  formatSafeHostPathLabel,
  MAX_MISSION_CONTROL_DIFF_BYTES,
  resolveCompanionChatMode,
  scrubDiffSecrets,
  toCompanionCodeWorkspaceSummary,
  toCompanionConversationDetail,
  toCompanionConversationSummary,
} from "../src/main/companion-bridge.js";
import { withMainConversationId } from "../src/main/conversation-id.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import { assertFounderChatInput } from "../src/main/founder-runtime-helpers.js";
import type { FounderConversationView } from "../src/main/founder-runtime-types.js";

test("private run cancellation is restricted to its originating phone", () => {
  assert.equal(companionMayCancelRun(true, "device_a", "device_a"), true);
  assert.equal(companionMayCancelRun(true, "device_a", "device_b"), false);
  assert.equal(companionMayCancelRun(true, undefined, "device_a"), false);
  assert.equal(companionMayCancelRun(false, undefined, "device_a"), true);
});
import {
  attachmentHeader,
  CompanionServerV1,
  toCompanionApprovalView,
} from "../src/main/companion-server.js";

test("companion project requests must match the runtime project", () => {
  assert.doesNotThrow(() =>
    assertCompanionProject("workspace_root", undefined),
  );
  assert.doesNotThrow(() => assertCompanionProject("proj_a", "proj_a"));
  assert.doesNotThrow(() => assertCompanionProject(undefined, "proj_a"));
  assert.throws(
    () => assertCompanionProject("proj_a", "proj_b"),
    /not active/u,
  );
  assert.throws(
    () => assertCompanionProject("workspace_root", "proj_a"),
    /not active/u,
  );
});

test("companion bridge forwards projectId on uploads/chats and enforces project + conversation attachment ownership", async () => {
  const started: Array<{
    readonly projectId?: string;
    readonly conversationId?: string;
    readonly attachmentIds?: readonly string[];
  }> = [];
  const uploadedFor: Array<{
    readonly conversationId?: string;
    readonly projectId?: string | null;
  }> = [];
  let desktopProjectSwitches = 0;
  const runtime = {
    getActiveProjectId: () => "proj_a",
    resolveConversationContinuationProjectId: (conversationId: string) => {
      if (conversationId === "conv_a") return "proj_a";
      if (conversationId === "conv_b") return "proj_b";
      if (conversationId === "conv_loose") return null;
      throw new TypeError("Conversation is unavailable.");
    },
    assertConversationContinuation: (
      conversationId: string,
      projectId?: string | null,
    ) => {
      const owner = { conv_a: "proj_a", conv_b: "proj_b", conv_loose: null }[
        conversationId
      ];
      if (owner === undefined || owner !== projectId) {
        throw new TypeError("Conversation belongs to a different workspace.");
      }
    },
    assertCompanionAttachments: (
      conversationId: string,
      ids: readonly string[],
      projectId?: string | null,
    ) => {
      const target = projectId === undefined ? "proj_a" : projectId;
      const validForConv =
        (target === "proj_a" &&
          conversationId === "conv_a" &&
          ids.every((id) => id === "file_a")) ||
        (target === "proj_b" &&
          conversationId === "conv_b" &&
          ids.every((id) => id === "file_b"));
      if (!validForConv) {
        throw new TypeError(
          "An attachment is not available in this conversation and project.",
        );
      }
    },
    importCompanionAttachment: async (input: {
      readonly conversationId?: string;
      readonly projectId?: string | null;
    }) => {
      uploadedFor.push({
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        ...(input.projectId !== undefined
          ? { projectId: input.projectId }
          : {}),
      });
      const convId =
        input.conversationId ??
        (input.projectId === "proj_b" ? "conv_b" : "conv_a");
      return {
        conversationId: convId,
        file: {
          fileId: input.projectId === "proj_b" ? "file_b" : "file_a",
          displayName: "a.txt",
        },
      };
    },
  };
  const bridge = createCompanionRuntimeBridge({
    getFounderRuntime: () => runtime,
    getWorkspaceRuntime: () => ({
      activeProjectId: () => "proj_a",
      projectCatalogue: () => ({
        revision: 1,
        selectedProjectId: "proj_a",
        projects: [
          {
            id: "proj_a",
            name: "Project A",
            status: "active",
            updatedAt: "2026-12-06T08:00:00.000Z",
          },
          {
            id: "proj_b",
            name: "Project B",
            status: "active",
            updatedAt: "2026-12-06T08:01:00.000Z",
          },
          {
            id: "proj_archived",
            name: "Archived",
            status: "archived",
            updatedAt: "2026-12-06T07:00:00.000Z",
          },
        ],
      }),
    }),
    selectProject: async () => {
      desktopProjectSwitches += 1;
    },
    startChat: async (req: {
      readonly projectId?: string;
      readonly conversationId?: string;
      readonly attachmentIds?: readonly string[];
    }) => {
      started.push({
        ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
        ...(req.attachmentIds ? { attachmentIds: req.attachmentIds } : {}),
      });
      return {
        runId: `run_${started.length}`,
        conversationId: req.conversationId ?? "conv_new",
      };
    },
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  // Unknown or archived project fails closed.
  await assert.rejects(
    bridge.startChat({ prompt: "hello", projectId: "proj_missing" }),
    /not found/u,
  );
  await assert.rejects(
    bridge.startChat({ prompt: "hello", projectId: "proj_archived" }),
    /archived/u,
  );
  await assert.rejects(
    bridge.uploadAttachment({
      fileName: "a.txt",
      mimeType: "text/plain",
      dataBase64: "YQ==",
      projectId: "proj_missing",
    }),
    /not found/u,
  );

  // Cross-project and foreign attachmentIds fail closed.
  await assert.rejects(
    bridge.startChat({
      prompt: "hello",
      projectId: "proj_b",
      conversationId: "conv_b",
      attachmentIds: ["file_a"],
    }),
    /not available/u,
  );
  await assert.rejects(
    bridge.startChat({
      prompt: "hello",
      projectId: "proj_a",
      conversationId: "conv_a",
      attachmentIds: ["other"],
    }),
    /not available/u,
  );
  await assert.rejects(
    bridge.startChat({
      prompt: "hello",
      projectId: "proj_a",
      conversationId: "conv_a",
      attachmentIds: ["einc_123"],
    }),
    /standard conversation/u,
  );
  await assert.rejects(
    bridge.startChat({
      prompt: "hello",
      privacyMode: "incognito",
      conversationId: "incog_a",
      attachmentIds: ["file_a"],
    }),
    /standard conversation/u,
  );
  assert.equal(started.length, 0);
  assert.equal(uploadedFor.length, 0);

  // Valid cross-project upload & chat forward projectId + attachmentIds without mutating desktop active project.
  const uploadedB = await bridge.uploadAttachment({
    fileName: "b.txt",
    mimeType: "text/plain",
    dataBase64: "Yg==",
    projectId: "proj_b",
  });
  assert.equal(uploadedB.fileId, "file_b");
  assert.deepEqual(uploadedFor, [{ projectId: "proj_b" }]);

  await bridge.startChat({
    prompt: "hello project B",
    projectId: "proj_b",
    conversationId: "conv_b",
    attachmentIds: ["file_b"],
  });
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], {
    projectId: "proj_b",
    conversationId: "conv_b",
    attachmentIds: ["file_b"],
  });

  // With no project named, a reply stays with the chat's own project.
  await bridge.startChat({ prompt: "carry on", conversationId: "conv_b" });
  await bridge.startChat({ prompt: "carry on", conversationId: "conv_loose" });
  assert.deepEqual(
    started.slice(1).map((entry) => entry.projectId),
    ["proj_b", "workspace_root"],
  );
  await bridge.uploadAttachment({
    fileName: "b.txt",
    mimeType: "text/plain",
    dataBase64: "Yg==",
    conversationId: "conv_b",
  });
  assert.deepEqual(uploadedFor.at(-1), {
    conversationId: "conv_b",
    projectId: "proj_b",
  });
  // Naming the wrong project for a chat is refused, not quietly corrected.
  await assert.rejects(
    bridge.startChat({
      prompt: "carry on",
      projectId: "proj_a",
      conversationId: "conv_b",
    }),
    /different workspace/u,
  );
  // A chat this computer does not hold is still refused.
  await assert.rejects(
    bridge.startChat({
      prompt: "carry on",
      projectId: "proj_a",
      conversationId: "conv_unknown",
    }),
    /different workspace/u,
  );
  assert.equal(desktopProjectSwitches, 0);
});

test("companion private sessions are bound to their originating device", async () => {
  let clears = 0;
  const runtime = {
    getActiveProjectId: () => undefined,
    clearIncognitoConversation: () => {
      clears += 1;
      return true;
    },
  };
  const bridge = createCompanionRuntimeBridge({
    getFounderRuntime: () => runtime,
    startChat: async () => ({ runId: "run_a", conversationId: "incog_a" }),
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);
  await bridge.startChat(
    { prompt: "private", privacyMode: "incognito" },
    { deviceId: "device_a" },
  );
  await assert.rejects(
    bridge.startChat(
      { prompt: "other", privacyMode: "incognito", conversationId: "incog_a" },
      { deviceId: "device_b" },
    ),
    /unavailable/u,
  );
  await assert.rejects(
    bridge.clearIncognito!("incog_a", { deviceId: "device_b" }),
    /unavailable/u,
  );
  await bridge.startChat(
    { prompt: "continue", privacyMode: "incognito", conversationId: "incog_a" },
    { deviceId: "device_a" },
  );
  assert.deepEqual(
    await bridge.clearIncognito!("incog_a", { deviceId: "device_a" }),
    { cleared: true },
  );
  assert.equal(clears, 1);
  await assert.rejects(
    bridge.startChat(
      {
        prompt: "after clear",
        privacyMode: "incognito",
        conversationId: "incog_a",
      },
      { deviceId: "device_a" },
    ),
    /unavailable/u,
  );
});

test("CompanionServerV1 binds loopback, pairs, streams WS events, resolves approvals, and disconnects on revocation", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-srv-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });

  const broker = new ApprovalBrokerV1();
  let cancelledRunId: string | undefined;
  let cancelledByDevice: string | undefined;
  let clearedIncognitoId: string | undefined;
  let lastStartContextDeviceId: string | undefined;
  let lastStartMode: string | undefined;
  let startChatCalls = 0;
  let uploadedFileName: string | undefined;
  let uploadCalls = 0;
  let selectedProject = "workspace_root";
  let clockOffsetMs = 0;

  const server = await CompanionServerV1.create({
    auth,
    port: 0,
    now: () => new Date(Date.now() + clockOffsetMs),
    pingIntervalMs: 0,
    bridge: {
      getHostName: () => "teyrin-host",
      listModels: async () => [
        {
          value: "auto",
          routeId: "auto",
          label: "Auto (smart routing)",
          provider: "Auto",
          local: false,
        },
      ],
      listConversations: async () => [
        {
          id: "conv_1",
          title: "Morning check-in",
          updatedAt: "2026-11-27T09:00:00.000Z",
          pinned: false,
          preview: "Hello from PC",
          hasActiveRun: false,
        },
      ],
      getConversation: async (id) =>
        id === "conv_1"
          ? {
              id: "conv_1",
              title: "Morning check-in",
              updatedAt: "2026-11-27T09:00:00.000Z",
              pinned: false,
              messages: [
                {
                  id: "m1",
                  role: "user",
                  content: "Hello",
                  createdAt: "2026-11-27T09:00:00.000Z",
                },
              ],
            }
          : null,
      renameConversation: async () => undefined,
      setConversationPinned: async () => undefined,
      deleteConversation: async () => undefined,
      startChat: async (req, context) => {
        lastStartContextDeviceId = context?.deviceId;
        lastStartMode = req.chatMode;
        startChatCalls += 1;
        return {
          runId: "run_99",
          conversationId: "conv_1",
        };
      },
      cancelChat: async (req, context) => {
        cancelledRunId = req.runId;
        cancelledByDevice = context.deviceId;
        return true;
      },
      steerChat: ({ conversationId, runId, note }) =>
        conversationId === "conv_1" &&
        runId === "run_99" &&
        note === "Focus on the first finding.",
      clearIncognito: async (conversationId) => {
        clearedIncognitoId = conversationId;
        return { cleared: true };
      },
      uploadAttachment: async (req) => {
        uploadCalls += 1;
        uploadedFileName = req.fileName;
        return {
          fileId: "file_1",
          fileName: req.fileName,
          extractionSummary: "1 page",
          conversationId: "conv_1",
        };
      },
      downloadArtifact: async (artifactId, versionId) =>
        artifactId === "art_1"
          ? {
              bytes: Buffer.from("PK_MOCK_DOCX", "utf8"),
              fileName: versionId === "ver_1" ? "Briefing.docx" : versionId,
              mimeType:
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            }
          : null,
      listProjects: async () => ({
        activeProjectId: selectedProject,
        projects: [
          {
            id: "proj_1",
            name: "Android Companion",
            updatedAt: "2026-11-27T09:00:00.000Z",
            conversationCount: 2,
          },
        ],
      }),
      selectProject: async (projectId) => {
        selectedProject = projectId;
      },
      listPendingApprovals: () =>
        broker.listPending().map(toCompanionApprovalView),
      decideApproval: async (approvalId, decision, payloadDigest, options) => {
        const pending = broker
          .listPending()
          .find((item) => item.approvalId === approvalId);
        assert.ok(pending);
        const view = toCompanionApprovalView(pending);
        if (!payloadDigest || payloadDigest !== view.payloadDigest) {
          throw new TypeError("Approval payload digest mismatch.");
        }
        broker.decide({
          approvalId,
          ...(options?.commandPattern
            ? { commandPattern: options.commandPattern }
            : {}),
          decision,
          nonce: pending.nonce,
          ...(options?.scope ? { scope: options.scope } : {}),
        });
      },
      listBriefings: async () => [
        {
          scheduleId: "sched_1",
          scheduleName: "Daily Digest",
          runId: "srun_1",
          status: "completed",
          completedAt: "2026-11-27T08:00:00.000Z",
          summary: "All quiet today.",
        },
      ],
      runBriefingNow: async () => ({ started: true }),
    },
  });

  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint works without auth; protected endpoints fail closed (401).
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const unauthRes = await fetch(`${baseUrl}/api/v1/bootstrap`);
    assert.equal(unauthRes.status, 401);

    // 2. Pair via single-use QR session.
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 8 Pro",
        platform: "android",
        appVersion: "1.0.0",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as {
      deviceId: string;
      accessToken: string;
    };
    const headers = { Authorization: `Bearer ${paired.accessToken}` };

    // 3. Bootstrap, attachments, artifacts, projects, chat start/cancel.
    const bootstrapRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers,
    });
    assert.equal(bootstrapRes.status, 200);
    const bootstrap = (await bootstrapRes.json()) as {
      hostName: string;
      capabilities: { chatModesV1: boolean; codeWorkspacesV1: boolean };
      conversations: unknown[];
      briefings: unknown[];
    };
    assert.equal(bootstrap.hostName, "teyrin-host");
    assert.equal(bootstrap.capabilities.chatModesV1, true);
    assert.equal(bootstrap.capabilities.codeWorkspacesV1, false);
    assert.equal(bootstrap.conversations.length, 1);
    assert.equal(bootstrap.briefings.length, 1);

    const upload = (fileName: string) =>
      fetch(`${baseUrl}/api/v1/attachments`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          clientUploadId: "message_1:0",
          fileName,
          mimeType: "application/pdf",
          dataBase64: Buffer.from("%PDF-1.4").toString("base64"),
        }),
      });
    const [uploadRes, retryRes] = await Promise.all([
      upload("notes.pdf"),
      upload("notes.pdf"),
    ]);
    assert.equal(uploadRes.status, 201);
    assert.equal(retryRes.status, 201);
    assert.deepEqual(await retryRes.json(), await uploadRes.json());
    assert.equal(uploadedFileName, "notes.pdf");
    const changed = await upload("different.pdf");
    assert.equal(changed.status, 400);
    await changed.json();
    assert.equal(uploadCalls, 1);

    const dlRes = await fetch(
      `${baseUrl}/api/v1/artifacts/art_1/ver_1/download`,
      { headers },
    );
    assert.equal(dlRes.status, 200);
    assert.equal(
      dlRes.headers.get("x-teyrin-content-sha256"),
      createHash("sha256").update("PK_MOCK_DOCX").digest("hex"),
    );
    assert.equal(await dlRes.text(), "PK_MOCK_DOCX");

    for (const name of [
      "Garden Room Build Guide — 8 × 10 ft.pdf",
      "Sam’s “plan” 🏡.pdf",
      "دليل البناء.pdf",
      "建築ガイド.pdf",
    ]) {
      const named = await fetch(
        `${baseUrl}/api/v1/artifacts/art_1/${encodeURIComponent(name)}/download`,
        { headers },
      );
      assert.equal(named.status, 200, name);
      assert.equal(await named.text(), "PK_MOCK_DOCX");
      const sent = named.headers.get("content-disposition") ?? "";
      assert.equal(decodeURIComponent(sent.split("UTF-8''")[1] ?? ""), name);
    }
    // Half an emoji, a line break and quotes can't break the header either.
    assert.equal(
      attachmentHeader('a\ud83c"\r\n(1).pdf'),
      "attachment; filename=\"a____(1).pdf\"; filename*=UTF-8''a____%281%29.pdf",
    );

    await fetch(`${baseUrl}/api/v1/projects/proj_1/select`, {
      method: "POST",
      headers,
    });
    assert.equal(selectedProject, "proj_1");

    await fetch(`${baseUrl}/api/v1/chat/cancel`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "run_99" }),
    });
    assert.equal(cancelledRunId, "run_99");
    assert.equal(cancelledByDevice, paired.deviceId);

    const guidance = {
      conversationId: "conv_1",
      runId: "run_99",
      note: "Focus on the first finding.",
    };
    const steer = (body: object, authenticated = true) =>
      fetch(`${baseUrl}/api/v1/chat/steer`, {
        method: "POST",
        headers: {
          ...(authenticated ? headers : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    assert.equal((await steer(guidance, false)).status, 401);
    assert.deepEqual(await (await steer(guidance)).json(), { accepted: true });
    assert.equal(
      (await steer({ ...guidance, conversationId: "conv_other" })).status,
      409,
    );
    assert.equal(
      (await steer({ ...guidance, note: " ".repeat(3) })).status,
      400,
    );

    const modeResponse = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Plan this", chatMode: "plan" }),
    });
    assert.equal(modeResponse.status, 202);
    assert.equal(lastStartMode, "plan");

    // 3b. Incognito chat start + private WS event delivery + clear endpoint.
    const incogStartRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Secret question",
        privacyMode: "incognito",
        incognitoLocalOnly: true,
      }),
    });
    assert.equal(incogStartRes.status, 202);
    assert.equal(lastStartContextDeviceId, paired.deviceId);

    // 3c. A retry with the same clientMessageId returns the same run and does
    // not start a duplicate (offline-outbox idempotency).
    const callsBefore = startChatCalls;
    const sendWithId = (clientMessageId: string) =>
      fetch(`${baseUrl}/api/v1/chat/start`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ clientMessageId, prompt: "Queued offline" }),
      });
    const firstSend = await sendWithId("out_retry_1");
    // A recovered upload can still be in the desktop's 30-minute receipt window.
    clockOffsetMs = 11 * 60_000;
    const retrySend = await sendWithId("out_retry_1");
    clockOffsetMs = 0;
    assert.equal(firstSend.status, 202);
    assert.equal(retrySend.status, 202);
    assert.deepEqual(await retrySend.json(), await firstSend.json());
    assert.equal(startChatCalls, callsBefore + 1);
    const changedRetry = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientMessageId: "out_retry_1",
        prompt: "Different message",
      }),
    });
    assert.equal(changedRetry.status, 400);
    assert.equal(startChatCalls, callsBefore + 1);
    await sendWithId("out_retry_2");
    assert.equal(startChatCalls, callsBefore + 2);

    const incogClearRes = await fetch(`${baseUrl}/api/v1/incognito/clear`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "incog_test_1" }),
    });
    assert.equal(incogClearRes.status, 200);
    assert.equal(clearedIncognitoId, "incog_test_1");

    // 4. WebSocket connection + live event stream + approval decision via digest check.
    const wsCtor = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new wsCtor(`ws://127.0.0.1:${port}/api/v1/ws`, { headers });
    const wsEvents: Array<{
      type: string;
      seq: number;
      payload: Record<string, unknown>;
    }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("WS open failed")));
    });
    ws.addEventListener("message", (event) => {
      wsEvents.push(JSON.parse(String(event.data)));
    });

    const seqBeforePrivate = server.latestSeq;
    server.sendPrivateEventToDevice(paired.deviceId, "chat.event", {
      conversationId: "incog_test_1",
      runId: "run_priv",
      chatEvent: { type: "chat.delta", content: "Private whisper" },
    });
    assert.equal(
      server.latestSeq,
      seqBeforePrivate,
      "Private incognito events must never enter the shared replay bus",
    );

    server.publishChatEvent({ runId: "run_99", delta: "Hello phone" });

    // Trigger a pending approval in ApprovalBrokerV1 and resolve it via companion HTTP.
    const approvalPromise = broker.requestApproval({
      destination: "alice@example.com",
      fields: [{ label: "To", value: "alice@example.com" }],
      kind: "google.gmail.send",
      payload: { to: "alice@example.com", subject: "Hi" },
      question: "Send email to Alice?",
      toolCallId: "tc_1",
      toolName: "gmail.send",
    });

    const pendingView = toCompanionApprovalView(broker.listPending()[0]!);
    // Notice raw nonce is never exposed to companion clients, while scoped metadata is.
    assert.equal("nonce" in pendingView, false);
    assert.equal(pendingView.allowAlwaysPermitted, true);
    assert.ok(
      typeof pendingView.payloadHash === "string" &&
        pendingView.payloadHash.length === 64,
    );
    assert.ok(pendingView.scope);

    // Missing payload digest is rejected.
    const missingDigestDecide = await fetch(
      `${baseUrl}/api/v1/approvals/${pendingView.approvalId}/decide`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: "allow_once",
        }),
      },
    );
    assert.equal(missingDigestDecide.status, 400);

    // Mismatched payload digest is rejected.
    const badDecide = await fetch(
      `${baseUrl}/api/v1/approvals/${pendingView.approvalId}/decide`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: "allow_once",
          payloadDigest: "0".repeat(64),
        }),
      },
    );
    assert.equal(badDecide.status, 400);

    // Valid digest resolves the broker promise cleanly.
    const okDecide = await fetch(
      `${baseUrl}/api/v1/approvals/${pendingView.approvalId}/decide`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: "allow_once",
          payloadDigest: pendingView.payloadDigest,
        }),
      },
    );
    assert.equal(okDecide.status, 200);
    const outcome = await approvalPromise;
    assert.equal(outcome.approved, true);

    // Scoped high-risk network command exposes allowAlwaysPermitted=false + scope and accepts allow_pattern.
    const netPromise = broker.requestApproval({
      destination: "Coding sandbox · demo",
      fields: [
        { label: "Workspace", value: "demo" },
        {
          label: "Command (with network access)",
          value: "pnpm test --filter a",
        },
      ],
      kind: "code.network_run",
      payload: {
        command: "pnpm test --filter a",
        workspace: "ws_1234567890ab",
      },
      question: "Run this command with network access?",
      scope: {
        permittedDomains: ["registry.npmjs.org"],
        workspaceId: "ws_1234567890ab",
      },
      toolCallId: "tc_net_1",
      toolName: "code.network_run",
    });
    const netView = toCompanionApprovalView(broker.listPending()[0]!);
    assert.equal(netView.allowAlwaysPermitted, false);
    assert.deepEqual(netView.scope?.permittedDomains, ["registry.npmjs.org"]);
    const patternDecide = await fetch(
      `${baseUrl}/api/v1/approvals/${netView.approvalId}/decide`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          commandPattern: "pnpm test",
          decision: "allow_pattern",
          payloadDigest: netView.payloadDigest,
          scope: { workspaceId: "ws_1234567890ab" },
        }),
      },
    );
    assert.equal(patternDecide.status, 200);
    assert.equal((await netPromise).approved, true);

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(wsEvents.some((e) => e.type === "connected"));
    assert.ok(wsEvents.some((e) => e.type === "chat.event"));

    // 5. Revoking device immediately closes active WS with code 4001.
    const closedPromise = new Promise<number>((resolve) => {
      ws.addEventListener("close", (evt) => resolve(evt.code));
    });
    await auth.revokeDevice(paired.deviceId);
    server.disconnectDevice(paired.deviceId);
    const closeCode = await closedPromise;
    assert.equal(closeCode, 4001);
  } finally {
    await server.stop();
    // The auth store may still be finishing a write after stop: retry.
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("CompanionServerV1 enforces token TTL expiry (401), supports token renewal/rotation, and preserves device revocation", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-exp-"));
  let currentNowMs = Date.parse("2026-12-01T10:00:00.000Z");
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
    now: () => new Date(currentNowMs),
  });

  const server = await CompanionServerV1.create({
    auth,
    port: 0,
    pingIntervalMs: 0,
    tokenTtlMs: 60 * 60 * 1_000, // 1 hour for deterministic test
    now: () => new Date(currentNowMs),
    bridge: {
      getHostName: () => "teyrin-host",
      listModels: async () => [],
      listConversations: async () => [],
      getConversation: async () => null,
      renameConversation: async () => undefined,
      setConversationPinned: async () => undefined,
      deleteConversation: async () => undefined,
      startChat: async () => ({ conversationId: "c1", runId: "r1" }),
      cancelChat: async () => true,
      uploadAttachment: async (req) => ({
        fileId: "f1",
        fileName: req.fileName,
      }),
      downloadArtifact: async () => null,
      listProjects: async () => ({ activeProjectId: "p1", projects: [] }),
      selectProject: async () => undefined,
      listPendingApprovals: () => [],
      decideApproval: async () => undefined,
      listBriefings: async () => [],
      runBriefingNow: async () => ({ started: true }),
    },
  });

  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 9",
        platform: "android",
        appVersion: "1.0.0",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as {
      accessToken: string;
      deviceId: string;
      expiresAt: string;
    };
    assert.equal(paired.expiresAt, "2026-12-01T11:00:00.000Z");

    // Valid before expiry + bootstrap includes tokenExpiresAt
    const bootOk = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(bootOk.status, 200);
    const bootBody = (await bootOk.json()) as { tokenExpiresAt?: string };
    assert.equal(bootBody.tokenExpiresAt, "2026-12-01T11:00:00.000Z");

    // Renew/rotate token at +45m -> old token rejected, new token valid for another 1h
    currentNowMs += 45 * 60 * 1_000;
    const renewRes = await fetch(`${baseUrl}/api/v1/token/renew`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(renewRes.status, 200);
    const renewed = (await renewRes.json()) as {
      accessToken: string;
      deviceId: string;
      expiresAt: string;
    };
    assert.notEqual(renewed.accessToken, paired.accessToken);
    assert.equal(renewed.expiresAt, "2026-12-01T11:45:00.000Z");

    // In-flight requests with the previous token stay accepted inside the 60s grace window,
    // then fail with 401 strictly after grace expires.
    const oldInGrace = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(oldInGrace.status, 200);

    currentNowMs += 61_000;
    const oldRejected = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(oldRejected.status, 401);

    const newAccepted = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${renewed.accessToken}` },
    });
    assert.equal(newAccepted.status, 200);

    // Advance past rotated token's expiry -> rejected with 401 + code: "token_expired"
    currentNowMs += 61 * 60 * 1_000;
    const expiredRes = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${renewed.accessToken}` },
    });
    assert.equal(expiredRes.status, 401);
    const expiredBody = (await expiredRes.json()) as { code?: string };
    assert.equal(expiredBody.code, "token_expired");
  } finally {
    await server.stop();
    // The auth store may still be finishing a write after stop: retry.
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("toCompanionConversationDetail projects routeReason, orchestration steps/engines, and active orchestration runs", () => {
  const view: FounderConversationView = {
    id: "conv_orch",
    title: "Parallel build",
    updatedAt: "2026-12-06T07:00:00.000Z",
    pinned: false,
    messages: [
      { id: "u1", role: "user", content: "Build feature X" },
      { id: "a1", role: "assistant", content: "Done." },
      { id: "u2", role: "user", content: "Now add tests" },
    ],
    runs: [
      {
        runId: "run_done",
        attemptId: "att_1",
        assistantMessageId: "a1",
        status: "completed",
        partialText: "",
        partialTextTruncated: false,
        artifacts: [],
        citations: [],
        unavailableSourceCount: 0,
        route: {
          displayName: "Qwen3 8B",
          model: "qwen3:8b",
          providerId: "ollama",
          reason: "Local route chosen by Balanced preset (4/4 verified).",
        },
        orchestration: {
          workPackageId: "wp_1",
          status: "completed",
          currentStage: "completed",
          goal: "Build feature X",
          localAttempts: 1,
          maxLocalRepairAttempts: 2,
          cloudEscalated: false,
          spentUsd: 0,
          maxSpendUsd: 1,
          verificationPassed: true,
          mergeCommitSha: "abcdef1234567890",
          parallelMode: true,
          activeConcurrency: 0,
          maxConcurrency: 2,
          completedSteps: 1,
          totalSteps: 1,
          goalSteps: [
            {
              id: "step_1",
              title: "Implement core",
              status: "completed",
              providerId: "claude-cli",
              modelId: "claude-sonnet-4",
              workerRole: "implementation",
              engine: "claude-cli",
              health: "healthy",
              progressNote: "Committed",
            },
          ],
        },
      },
      {
        runId: "run_active",
        attemptId: "att_2",
        status: "active",
        partialText: "",
        partialTextTruncated: false,
        artifacts: [],
        citations: [],
        unavailableSourceCount: 0,
        route: {
          displayName: "Claude Sonnet 4",
          model: "claude-sonnet-4",
          providerId: "anthropic",
          reason: "Escalated for multi-file test repair.",
        },
        orchestration: {
          workPackageId: "wp_2",
          status: "implementing",
          currentStage: "implementing",
          goal: "Add tests",
          localAttempts: 1,
          maxLocalRepairAttempts: 2,
          cloudEscalated: false,
          spentUsd: 0.02,
          maxSpendUsd: 0.5,
          parallelMode: true,
          activeConcurrency: 1,
          maxConcurrency: 2,
          completedSteps: 0,
          totalSteps: 1,
          goalSteps: [
            {
              id: "step_t1",
              title: "Write unit tests",
              status: "running",
              engine: "codex-cli",
              health: "degraded",
              progressNote: "Running vitest",
            },
          ],
        },
      },
    ],
  };

  const detail = toCompanionConversationDetail(view);
  assert.equal(detail.activeRunId, "run_active");
  assert.equal(detail.messages.length, 4);

  const completedMsg = detail.messages[1]!;
  assert.equal(
    completedMsg.routeReason,
    "Local route chosen by Balanced preset (4/4 verified).",
  );
  assert.equal(completedMsg.orchestration?.parallelMode, true);
  assert.equal(completedMsg.orchestration?.mergeCommitSha, "abcdef1234567890");
  assert.equal(
    completedMsg.orchestration?.goalSteps?.[0]?.engine,
    "claude-cli",
  );

  const activeMsg = detail.messages[3]!;
  assert.equal(activeMsg.id, "conv_orch-run-run_active");
  assert.equal(activeMsg.modelLabel, "Claude Sonnet 4");
  assert.equal(activeMsg.routeReason, "Escalated for multi-file test repair.");
  assert.equal(activeMsg.orchestration?.status, "implementing");
  assert.equal(activeMsg.orchestration?.goalSteps?.[0]?.health, "degraded");

  // Brand-new active run before any delta/orchestration summary is also projected
  // so Android immediately renders a working state instead of a blank screen.
  const freshActiveDetail = toCompanionConversationDetail({
    id: "conv_fresh_orch",
    title: "Fresh orch",
    updatedAt: "2026-12-09T17:30:00.000Z",
    pinned: false,
    messages: [
      {
        id: "u1",
        role: "user",
        content: "complete phase 0",
      },
    ],
    runs: [
      {
        runId: "run_fresh",
        attemptId: "att_1",
        userEventId: "u1",
        status: "active",
        partialText: "",
        partialTextTruncated: false,
        citations: [],
        artifacts: [],
        unavailableSourceCount: 0,
      },
    ],
  });
  assert.equal(freshActiveDetail.activeRunId, "run_fresh");
  assert.equal(freshActiveDetail.messages.length, 2);
  assert.equal(
    freshActiveDetail.messages[1]?.id,
    "conv_fresh_orch-run-run_fresh",
  );
  assert.equal(freshActiveDetail.messages[1]?.role, "assistant");
});

test("formatSafeHostPathLabel and assertCompanionCodeWorkspace protect sensitive paths and reject unknown folders", async () => {
  const cloneWorkspace: CodeWorkspaceV1 = {
    id: "ws_111111111111",
    name: "private-repo",
    baseCommit: "abc",
    baseBranch: "main",
    checkpoints: [],
    createdAt: "2026-12-06T08:00:00.000Z",
    mode: "sandbox",
    source: {
      kind: "clone",
      url: "https://x-access-token:ghs_secret_token@github.com/org/private-repo.git?token=leak",
    },
  };
  const cloneSummary = toCompanionCodeWorkspaceSummary(cloneWorkspace);
  assert.equal(cloneSummary.hostPathLabel, "github.com/org/private-repo");
  assert.equal(cloneSummary.branch, "main");
  assert.equal(cloneSummary.mode, "sandbox");
  assert.ok(!cloneSummary.hostPathLabel?.includes("secret"));
  assert.ok(!cloneSummary.hostPathLabel?.includes("leak"));

  const sensitiveFolder: CodeWorkspaceV1 = {
    id: "ws_222222222222",
    name: "keys",
    baseCommit: "abc",
    checkpoints: [],
    createdAt: "2026-12-06T08:00:00.000Z",
    mode: "direct",
    execution: "host",
    source: {
      kind: "folder",
      label: "keys",
      hostPath: join(process.env["HOME"] ?? "/tmp", ".ssh", "keys"),
    },
  };
  assert.equal(formatSafeHostPathLabel(sensitiveFolder), "keys");

  assert.doesNotThrow(() =>
    assertCompanionCodeWorkspace(undefined, [{ id: "ws_111111111111" }]),
  );
  assert.doesNotThrow(() =>
    assertCompanionCodeWorkspace(null, [{ id: "ws_111111111111" }]),
  );
  assert.doesNotThrow(() =>
    assertCompanionCodeWorkspace("ws_111111111111", [
      { id: "ws_111111111111" },
    ]),
  );
  assert.throws(
    () =>
      assertCompanionCodeWorkspace("ws_999999999999", [
        { id: "ws_111111111111" },
      ]),
    /unavailable/u,
  );

  // resolveCompanionChatMode treats explicit codeWorkspaceId as hasConversationFolder = true.
  assert.equal(
    await resolveCompanionChatMode({
      prompt: "Fix the failing unit test",
      codeWorkspaceId: "ws_111111111111",
    }),
    "build",
  );
  assert.equal(
    await resolveCompanionChatMode({
      prompt: "Orchestrate the database migration",
      codeWorkspaceId: "ws_111111111111",
    }),
    "orchestrate",
  );
  assert.equal(
    await resolveCompanionChatMode({
      prompt: "Fix the failing unit test",
      codeWorkspaceId: null,
    }),
    "ask",
  );
  assert.equal(
    await resolveCompanionChatMode({
      prompt: "Fix the failing unit test",
      privacyMode: "incognito",
      codeWorkspaceId: "ws_111111111111",
    }),
    "ask",
  );
});

test("companion bridge serves cross-project recent chats, real project counts, resilient bootstrap, code workspaces, and WS sync", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-sync-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });
  const broker = new ApprovalBrokerV1();

  let activeProjectId: string | undefined = "proj_a";
  const activeCodeWorkspaceByProject: Record<string, string | undefined> = {
    proj_a: "ws_aaaaaaaaaaaa",
    proj_b: "ws_bbbbbbbbbbbb",
  };
  let busyDesktopRuns = false;
  const startedRequests: Array<{
    readonly prompt: string;
    readonly projectId?: string;
    readonly codeWorkspaceId?: string | null;
    readonly chatMode?: string;
  }> = [];

  const allWorkspaces: readonly CodeWorkspaceV1[] = [
    {
      id: "ws_aaaaaaaaaaaa",
      name: "Teyrin",
      projectId: "proj_a",
      baseCommit: "111",
      baseBranch: "reboot/review-fixes",
      checkpoints: [],
      createdAt: "2026-12-06T08:00:00.000Z",
      mode: "direct",
      execution: "sandbox",
      source: {
        kind: "folder",
        label: "Teyrin",
        hostPath: join(process.env["HOME"] ?? "/tmp", "Developer", "Teyrin"),
      },
    },
    {
      id: "ws_a2a2a2a2a2a2",
      name: "Teyrin-wt",
      projectId: "proj_a",
      baseCommit: "222",
      checkpoints: [],
      createdAt: "2026-12-06T08:05:00.000Z",
      mode: "worktree",
      execution: "host",
      source: {
        kind: "worktree",
        label: "Teyrin-wt",
        hostRepoPath: "/repo/Teyrin",
        worktreePath: "/repo/Teyrin-wt",
        branch: "feat/companion",
      },
    },
    {
      id: "ws_bbbbbbbbbbbb",
      name: "OtherRepo",
      projectId: "proj_b",
      baseCommit: "333",
      baseBranch: "main",
      checkpoints: [],
      createdAt: "2026-12-06T08:10:00.000Z",
      mode: "direct",
      execution: "sandbox",
      source: {
        kind: "folder",
        label: "OtherRepo",
        hostPath: "/other/OtherRepo",
      },
    },
  ];

  const sidebarSummaries: readonly FounderConversationView[] = [
    {
      id: "conv_a_ok",
      title: "Active project good chat",
      updatedAt: "2026-12-06T08:10:00.000Z",
      pinned: true,
      projectId: "proj_a",
      codeWorkspaceId: "ws_aaaaaaaaaaaa",
      messages: [],
      runs: [],
    },
    {
      id: "conv_a_corrupt",
      title: "Corrupt active chat",
      updatedAt: "2026-12-06T08:09:00.000Z",
      pinned: false,
      projectId: "proj_a",
      messages: [],
      runs: [],
    },
    {
      id: "conv_b_cross",
      title: "Project B chat",
      updatedAt: "2026-12-06T08:08:00.000Z",
      pinned: false,
      projectId: "proj_b",
      codeWorkspaceId: "ws_bbbbbbbbbbbb",
      messages: [],
      runs: [],
    },
    {
      id: "conv_root",
      title: "Root workspace chat",
      updatedAt: "2026-12-06T08:07:00.000Z",
      pinned: false,
      projectId: null,
      messages: [],
      runs: [],
    },
    {
      id: "incog_leaked_guard",
      title: "Should never appear",
      updatedAt: "2026-12-06T08:11:00.000Z",
      pinned: false,
      projectId: "proj_a",
      messages: [],
      runs: [],
    },
  ];

  const mockFounderRuntime = {
    getActiveProjectId: () => activeProjectId,
    getProviderState: async () => ({ profiles: [] }),
    listLocalClis: async () => [],
    getConversationSummaries: (sidebar?: boolean) =>
      sidebar
        ? sidebarSummaries
        : sidebarSummaries.filter(
            (entry) => (entry.projectId ?? undefined) === activeProjectId,
          ),
    getConversation: async (
      conversationId: string,
      _resolveConnectorCitation?: unknown,
      options?: { readonly projectId?: string | null },
    ) => {
      if (conversationId === "conv_a_corrupt") {
        throw new Error("Simulated corrupted transcript");
      }
      const summary = sidebarSummaries.find((s) => s.id === conversationId);
      const targetProject =
        options?.projectId !== undefined
          ? options.projectId === null || options.projectId === "workspace_root"
            ? undefined
            : options.projectId
          : activeProjectId;
      if (!summary || (summary.projectId ?? undefined) !== targetProject) {
        throw new TypeError("Conversation is unavailable.");
      }
      return {
        ...summary,
        messages: [
          {
            id: `m_${conversationId}`,
            role: "assistant" as const,
            content: `Latest reply for ${conversationId}`,
          },
        ],
        runs:
          conversationId === "conv_a_ok"
            ? [
                {
                  runId: "run_active_a",
                  attemptId: "att_1",
                  status: "active" as const,
                  partialText: "Working...",
                  partialTextTruncated: false,
                  artifacts: [],
                  citations: [],
                  unavailableSourceCount: 0,
                },
              ]
            : [],
      };
    },
    codeState: (projectId?: string | null) => {
      const targetProject =
        projectId === undefined
          ? activeProjectId
          : projectId === null || projectId === "workspace_root"
            ? undefined
            : projectId;
      const scoped = allWorkspaces.filter(
        (workspace) => workspace.projectId === targetProject,
      );
      const currentKey = targetProject ?? "workspace_root";
      const activeId = activeCodeWorkspaceByProject[currentKey];
      const active = scoped.find((workspace) => workspace.id === activeId);
      return {
        ...(active ? { activeWorkspaceId: active.id } : {}),
        workspaces: scoped,
      };
    },
    selectCodeWorkspace: (id: string | null) => {
      const currentKey = activeProjectId ?? "workspace_root";
      activeCodeWorkspaceByProject[currentKey] = id ?? undefined;
    },
    loadCompanionChatReceipt: () => undefined,
  };

  const mockWorkspaceRuntime = {
    activeProjectId: () => activeProjectId,
    projectCatalogue: () => ({
      revision: 1,
      selectedProjectId: activeProjectId,
      projects: [
        {
          id: "proj_a",
          name: "Project Alpha",
          status: "active",
          updatedAt: "2026-12-06T08:00:00.000Z",
        },
        {
          id: "proj_b",
          name: "Project Beta",
          status: "active",
          updatedAt: "2026-12-06T08:01:00.000Z",
        },
        {
          id: "proj_archived",
          name: "Archived",
          status: "archived",
          updatedAt: "2026-12-06T07:00:00.000Z",
        },
      ],
    }),
  };

  let desktopSelectProjectCalls = 0;
  const bridge = createCompanionRuntimeBridge({
    approvalBroker: broker,
    getFounderRuntime: () => mockFounderRuntime,
    getScheduledTaskRuntime: () => ({ list: () => [] }),
    getWorkspaceRuntime: () => mockWorkspaceRuntime,
    hasActiveChatRuns: () => busyDesktopRuns,
    selectProject: async (projectId: string) => {
      desktopSelectProjectCalls += 1;
      activeProjectId = projectId === "workspace_root" ? undefined : projectId;
    },
    startChat: async (req: {
      readonly prompt: string;
      readonly projectId?: string;
      readonly codeWorkspaceId?: string | null;
      readonly chatMode?: string;
      readonly conversationId?: string;
    }) => {
      startedRequests.push({
        prompt: req.prompt,
        ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
        ...(req.codeWorkspaceId !== undefined
          ? { codeWorkspaceId: req.codeWorkspaceId }
          : {}),
        ...(req.chatMode !== undefined ? { chatMode: req.chatMode } : {}),
      });
      return {
        runId: `run_${startedRequests.length}`,
        conversationId: req.conversationId ?? "conv_new",
      };
    },
    cancelChat: () => true,
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated code-workspaces endpoints fail closed with 401.
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/code-workspaces`)).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/code-workspaces/select`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codeWorkspaceId: "ws_aaaaaaaaaaaa" }),
        })
      ).status,
      401,
    );

    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 11 Pro XL",
        platform: "android",
        appVersion: "1.1.1",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${paired.accessToken}` };

    // 1. Resilient bootstrap returns all cross-project chats (excluding incognito),
    // real conversation counts, codeWorkspaces, and capabilities.codeWorkspacesV1 = true.
    const bootstrapRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers,
    });
    assert.equal(bootstrapRes.status, 200);
    const bootstrap = (await bootstrapRes.json()) as {
      capabilities: { chatModesV1: boolean; codeWorkspacesV1: boolean };
      activeProjectId: string;
      activeCodeWorkspaceId: string | null;
      conversations: Array<{
        id: string;
        projectId?: string;
        codeWorkspaceId?: string | null;
        preview: string;
        hasActiveRun: boolean;
      }>;
      projects: Array<{ id: string; conversationCount: number }>;
      codeWorkspaces: Array<{
        id: string;
        name: string;
        branch?: string;
        mode: string;
        execution?: string;
        projectId?: string;
        hostPathLabel?: string;
      }>;
    };
    assert.equal(bootstrap.capabilities.codeWorkspacesV1, true);
    assert.equal(bootstrap.activeProjectId, "workspace_root");
    assert.equal(bootstrap.activeCodeWorkspaceId, null);
    assert.deepEqual(
      bootstrap.conversations.map((c) => c.id),
      ["conv_a_ok", "conv_a_corrupt", "conv_b_cross", "conv_root"],
      "Incognito conversations must never appear in bootstrap; corrupt chat must not 500 bootstrap",
    );
    assert.equal(bootstrap.conversations[0]?.projectId, "proj_a");
    assert.equal(
      bootstrap.conversations[0]?.codeWorkspaceId,
      "ws_aaaaaaaaaaaa",
    );
    assert.equal(
      bootstrap.conversations[0]?.preview,
      "Latest reply for conv_a_ok",
    );
    assert.equal(bootstrap.conversations[0]?.hasActiveRun, true);
    assert.equal(bootstrap.conversations[1]?.preview, "");
    assert.equal(bootstrap.conversations[2]?.projectId, "proj_b");
    assert.equal(
      bootstrap.conversations[2]?.codeWorkspaceId,
      "ws_bbbbbbbbbbbb",
    );
    assert.equal(bootstrap.conversations[3]?.projectId, undefined);
    assert.deepEqual(bootstrap.projects, [
      {
        id: "proj_a",
        name: "Project Alpha",
        updatedAt: "2026-12-06T08:00:00.000Z",
        conversationCount: 2,
      },
      {
        id: "proj_b",
        name: "Project Beta",
        updatedAt: "2026-12-06T08:01:00.000Z",
        conversationCount: 1,
      },
    ]);
    assert.deepEqual(bootstrap.codeWorkspaces, []);
    const selected = await fetch(`${baseUrl}/api/v1/projects/proj_a/select`, {
      method: "POST",
      headers,
    });
    assert.equal(selected.status, 200);

    // 2. GET /api/v1/projects and GET /api/v1/code-workspaces expose codeWorkspaces.
    const projectsRes = await fetch(`${baseUrl}/api/v1/projects`, { headers });
    assert.equal(projectsRes.status, 200);
    const projectsBody = (await projectsRes.json()) as {
      activeCodeWorkspaceId: string | null;
      codeWorkspaces: Array<{ id: string }>;
    };
    assert.equal(projectsBody.activeCodeWorkspaceId, "ws_aaaaaaaaaaaa");
    assert.equal(projectsBody.codeWorkspaces.length, 2);

    const cwRes = await fetch(`${baseUrl}/api/v1/code-workspaces`, { headers });
    assert.equal(cwRes.status, 200);
    const cwBody = (await cwRes.json()) as {
      activeCodeWorkspaceId: string | null;
      codeWorkspaces: Array<{ id: string }>;
    };
    assert.equal(cwBody.activeCodeWorkspaceId, "ws_aaaaaaaaaaaa");
    assert.equal(cwBody.codeWorkspaces.length, 2);

    // 3. Connect WS to verify conversations.changed broadcasts on workspace & project selection.
    const wsCtor = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new wsCtor(`ws://127.0.0.1:${port}/api/v1/ws`, { headers });
    const wsEvents: Array<{ type: string; seq: number }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("WS open failed")));
    });
    ws.addEventListener("message", (event) => {
      wsEvents.push(JSON.parse(String(event.data)));
    });

    // Select another valid code workspace in proj_a -> 200 + WS conversations.changed.
    const selectCwOk = await fetch(`${baseUrl}/api/v1/code-workspaces/select`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ codeWorkspaceId: "ws_a2a2a2a2a2a2" }),
    });
    assert.equal(selectCwOk.status, 200);
    assert.deepEqual(await selectCwOk.json(), {
      activeCodeWorkspaceId: "ws_a2a2a2a2a2a2",
    });

    // Clear selection with {} (Kotlinx explicitNulls = false) -> 200 + null.
    const clearCwOk = await fetch(`${baseUrl}/api/v1/code-workspaces/select`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(clearCwOk.status, 200);
    assert.deepEqual(await clearCwOk.json(), { activeCodeWorkspaceId: null });

    // Selecting workspace belonging to another project fails closed (404).
    const crossProjCw = await fetch(
      `${baseUrl}/api/v1/code-workspaces/select`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ codeWorkspaceId: "ws_bbbbbbbbbbbb" }),
      },
    );
    assert.equal(crossProjCw.status, 404);

    // Malformed workspace id fails closed (400).
    const badCw = await fetch(`${baseUrl}/api/v1/code-workspaces/select`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ codeWorkspaceId: "../escape" }),
    });
    assert.equal(badCw.status, 400);

    // 4. Start chat with invalid / cross-project codeWorkspaceId fails closed (400).
    const badStartCw = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Refactor auth",
        projectId: "proj_a",
        chatMode: "build",
        codeWorkspaceId: "ws_bbbbbbbbbbbb",
      }),
    });
    assert.equal(badStartCw.status, 400);
    assert.equal(startedRequests.length, 0);

    // Incognito chat rejects codeWorkspaceId fail-closed (400).
    const badIncogCw = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Private code",
        privacyMode: "incognito",
        codeWorkspaceId: "ws_aaaaaaaaaaaa",
      }),
    });
    assert.equal(badIncogCw.status, 400);
    assert.equal(startedRequests.length, 0);

    // Valid codeWorkspaceId is accepted (202) and forwarded to startChat.
    const okStartCw = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Fix unit tests",
        projectId: "proj_a",
        chatMode: "orchestrate",
        codeWorkspaceId: "ws_aaaaaaaaaaaa",
      }),
    });
    assert.equal(okStartCw.status, 202);
    assert.equal(startedRequests.length, 1);
    assert.equal(startedRequests[0]?.codeWorkspaceId, "ws_aaaaaaaaaaaa");
    assert.equal(startedRequests[0]?.projectId, "proj_a");
    assert.equal(startedRequests[0]?.chatMode, "orchestrate");

    // 5. Cross-project getConversation works even when desktop has active runs, without mutating desktop active project (S06).
    busyDesktopRuns = true;
    const crossOpenBusy = await fetch(
      `${baseUrl}/api/v1/conversations/conv_b_cross`,
      { headers },
    );
    assert.equal(crossOpenBusy.status, 200);
    const crossDetail = (await crossOpenBusy.json()) as {
      id: string;
      projectId?: string;
      codeWorkspaceId?: string | null;
      messages: Array<{ content: string }>;
    };
    assert.equal(crossDetail.id, "conv_b_cross");
    assert.equal(crossDetail.projectId, "proj_b");
    assert.equal(crossDetail.codeWorkspaceId, "ws_bbbbbbbbbbbb");
    assert.equal(
      crossDetail.messages[0]?.content,
      "Latest reply for conv_b_cross",
    );
    assert.equal(activeProjectId, "proj_a");
    assert.equal(desktopSelectProjectCalls, 0);

    busyDesktopRuns = false;

    // Private conversation IDs are never readable via GET /api/v1/conversations/:id.
    const privOpen = await fetch(
      `${baseUrl}/api/v1/conversations/incog_leaked_guard`,
      { headers },
    );
    assert.equal(privOpen.status, 404);

    // 6. Selecting proj_b via POST /api/v1/projects/:id/select scopes companion view without changing desktop activeProjectId.
    const selectProjBRes = await fetch(
      `${baseUrl}/api/v1/projects/proj_b/select`,
      { method: "POST", headers },
    );
    assert.equal(selectProjBRes.status, 200);
    const selectProjBBody = (await selectProjBRes.json()) as {
      activeProjectId: string;
      codeWorkspaces: Array<{ id: string }>;
    };
    assert.equal(selectProjBBody.activeProjectId, "proj_b");
    assert.deepEqual(
      selectProjBBody.codeWorkspaces.map((w) => w.id),
      ["ws_bbbbbbbbbbbb"],
    );
    assert.equal(activeProjectId, "proj_a");
    assert.equal(desktopSelectProjectCalls, 0);

    const selectProjRes = await fetch(
      `${baseUrl}/api/v1/projects/proj_a/select`,
      { method: "POST", headers },
    );
    assert.equal(selectProjRes.status, 200);
    const selectProjBody = (await selectProjRes.json()) as {
      activeProjectId: string;
      codeWorkspaces: Array<{ id: string }>;
    };
    assert.equal(selectProjBody.activeProjectId, "proj_a");
    assert.equal(selectProjBody.codeWorkspaces.length, 2);
    assert.equal(desktopSelectProjectCalls, 0);

    await new Promise((r) => setTimeout(r, 40));
    const convChangedCount = wsEvents.filter(
      (event) => event.type === "conversations.changed",
    ).length;
    assert.ok(
      convChangedCount >= 3,
      `Expected >= 3 conversations.changed WS broadcasts, got ${convChangedCount}`,
    );

    ws.close();
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("Mission Control endpoints enforce auth, project checks, bounded scrubbed diff, exact-SHA merge, and chat budget/engine validation", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-mc-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });

  const stepActions: Array<{
    action: string;
    goalRunId: string;
    stepId: string;
  }> = [];
  const mergedGoals: string[] = [];
  const startedChats: Array<Record<string, unknown>> = [];

  const verifiedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const baseSha = "1111222233334444555566667777888899990000";
  let goalState: Record<string, unknown> = {
    schemaVersion: 1,
    goalRunId: "goal_mc_1",
    goal: "Ship Mission Control",
    workspaceId: "ws_1",
    projectId: "proj_a",
    conversationId: "conv_mc_1",
    baseBranch: "main",
    baseHeadSha: baseSha,
    worktreeBranch: "teyrin/goal_mc_1",
    worktreePath: "/tmp/wt/goal_mc_1",
    runUntilComplete: true,
    status: "awaiting_merge_approval",
    spentUsd: 1.45,
    reservedSpendUsd: 0.35,
    maxSpendUsd: 10,
    maxConcurrency: 3,
    elapsedMs: 12_000,
    consecutiveFailures: 0,
    maxConsecutiveFailures: 2,
    createdAt: "2026-12-06T08:00:00.000Z",
    updatedAt: "2026-12-06T08:30:00.000Z",
    finalVerification: {
      passed: true,
      summary: "All 42 tests passed.",
      commitSha: verifiedSha,
      checks: [{ name: "pnpm test", passed: true }],
    },
    steps: [
      {
        id: "step_schema",
        title: "Update schemas",
        description: "Add protocol DTOs",
        status: "completed",
        attempts: 1,
        dependencies: [],
        workerRole: "worker",
        engine: "opencode",
        health: "healthy",
        route: { providerId: "anthropic", modelId: "claude-sonnet-5-6" },
        commitSha: "abcdef1234567890",
        progressNote: "Schemas updated",
        startedAt: "2026-12-06T08:01:00.000Z",
        finishedAt: "2026-12-06T08:05:00.000Z",
      },
      {
        id: "step_ui",
        title: "Build desktop view",
        description: "Render DAG",
        status: "running",
        attempts: 1,
        dependencies: ["step_schema"],
        workerRole: "specialist",
        engine: "native",
        health: "healthy",
        route: { providerId: "ollama", modelId: "qwen3-coder:30b" },
        progressNote: "Rendering SVG edges",
        startedAt: "2026-12-06T08:05:30.000Z",
      },
    ],
  };

  const syntheticOpenAiKey = [
    "sk",
    "proj",
    "SUPERSECRETKEY1234567890ABCDEF",
  ].join("-");
  const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join(
    "_",
  );
  const syntheticBearer = ["Bearer", "supersecrettokenvalue1234567890"].join(
    " ",
  );
  const hugeSecretDiff = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "index 1111111..2222222 100644",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -1,2 +1,5 @@",
    "-const old = true;",
    `+const k1 = '${syntheticOpenAiKey}';`,
    `+const k2 = '${syntheticGhToken}';`,
    `+const k3 = '${syntheticBearer}';`,
    "+const ok = true;",
    "diff --git a/src/big.txt b/src/big.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/big.txt",
    "@@ -0,0 +1,2 @@",
    "+" + "x".repeat(80_000),
  ].join("\n");

  const runtime = {
    getActiveProjectId: () => "proj_a",
    codeState: () => ({ workspaces: [], activeWorkspaceId: null }),
    getProviderState: async () => ({ profiles: [] }),
    listLocalClis: async () => [],
    getConversationSummaries: () => [],
    getConversations: () => [],
    loadCompanionChatReceipt: () => undefined,
    listGoalRuns: async () => [goalState],
    getLocalResourceStatus: () => ({
      pressureLevel: "warn",
      highSwap: true,
      heavyBuildActive: false,
      loadedModel: { modelId: "qwen3-coder:30b" },
    }),
    pauseParallelStep: async (goalRunId: string, stepId: string) => {
      stepActions.push({ action: "pause", goalRunId, stepId });
      goalState = { ...goalState, updatedAt: "2026-12-06T08:31:00.000Z" };
      return goalState;
    },
    resumeParallelStep: async (goalRunId: string, stepId: string) => {
      stepActions.push({ action: "resume", goalRunId, stepId });
      return goalState;
    },
    cancelParallelStep: async (goalRunId: string, stepId: string) => {
      stepActions.push({ action: "cancel", goalRunId, stepId });
      return goalState;
    },
    retryParallelStep: async (goalRunId: string, stepId: string) => {
      stepActions.push({ action: "retry", goalRunId, stepId });
      return goalState;
    },
    readOrchestrationReview: async (_wpId: string, goalRunId?: string) => {
      assert.equal(goalRunId, "goal_mc_1");
      return { text: hugeSecretDiff, truncated: false };
    },
    mergeVerifiedGoal: async (
      goalRunId: string,
      confirm: (title: string, detail: string) => Promise<void>,
    ) => {
      await confirm(
        "Merge verified goal?",
        `teyrin/goal_mc_1 → main\nVerified commit: ${verifiedSha}\n\nAll 42 tests passed.`,
      );
      mergedGoals.push(goalRunId);
      goalState = {
        ...goalState,
        status: "completed",
        updatedAt: "2026-12-06T08:35:00.000Z",
      };
      return goalState;
    },
  };

  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () => runtime,
    getScheduledTaskRuntime: () => ({ list: () => [] }),
    getWorkspaceRuntime: () => ({
      projectCatalogue: () => ({ projects: [] }),
      activeProjectId: () => "proj_a",
    }),
    startChat: async (request: Record<string, unknown>) => {
      startedChats.push(request);
      return { runId: "run_mc_chat", conversationId: "conv_mc_1" };
    },
    cancelChat: () => true,
    selectProject: async () => undefined,
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });

  try {
    const port = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const pairing = auth.issuePairingSession(
      "https://teyrin.example.ts.net",
      "host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 9",
        platform: "android",
        appVersion: "1.2.0",
      }),
    });
    const paired = (await pairRes.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${paired.accessToken}` };

    // 1. Capabilities include missionControlV1 and incognitoAttachmentsV1.
    const bootstrapRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers,
    });
    assert.equal(bootstrapRes.status, 200);
    const bootstrap = (await bootstrapRes.json()) as {
      capabilities?: {
        missionControlV1?: boolean;
        incognitoAttachmentsV1?: boolean;
      };
    };
    assert.equal(bootstrap.capabilities?.missionControlV1, true);
    assert.equal(bootstrap.capabilities?.incognitoAttachmentsV1, true);

    // 2. Unauthenticated Mission Control requests are rejected with 401.
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/mission-control`)).status,
      401,
    );
    assert.equal(
      (
        await fetch(
          `${baseUrl}/api/v1/mission-control/goal_mc_1/steps/step_ui/pause`,
          { method: "POST" },
        )
      ).status,
      401,
    );

    // 3. GET /api/v1/mission-control returns campaigns + resourcePressure.
    const mcRes = await fetch(`${baseUrl}/api/v1/mission-control`, { headers });
    assert.equal(mcRes.status, 200);
    const mc = (await mcRes.json()) as {
      campaigns: Array<{
        goalRunId: string;
        spentUsd: number;
        reservedUsd: number;
        budgetUsd: number;
        activeConcurrency: number;
        maxConcurrency: number;
        verifiedCommitSha?: string;
        steps: Array<{
          stepId: string;
          engine?: string;
          dependencies?: string[];
        }>;
      }>;
      resourcePressure?: {
        pressureLevel: string;
        highSwap: boolean;
        heavyBuildActive: boolean;
        loadedModelId?: string;
        maxLocalConcurrent: number;
      };
    };
    assert.equal(mc.campaigns.length, 1);
    assert.equal(mc.campaigns[0]?.goalRunId, "goal_mc_1");
    assert.equal(mc.campaigns[0]?.spentUsd, 1.45);
    assert.equal(mc.campaigns[0]?.reservedUsd, 0.35);
    assert.equal(mc.campaigns[0]?.budgetUsd, 10);
    assert.equal(mc.campaigns[0]?.activeConcurrency, 1);
    assert.equal(mc.campaigns[0]?.maxConcurrency, 3);
    assert.equal(mc.campaigns[0]?.verifiedCommitSha, verifiedSha);
    assert.deepEqual(mc.campaigns[0]?.steps[1]?.dependencies, ["step_schema"]);
    assert.equal(mc.resourcePressure?.pressureLevel, "warn");
    assert.equal(mc.resourcePressure?.highSwap, true);
    assert.equal(mc.resourcePressure?.loadedModelId, "qwen3-coder:30b");
    assert.equal(mc.resourcePressure?.maxLocalConcurrent, 1);

    // 4. Per-worker step controls enforce project checks + valid actions.
    const wrongProjectStep = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_other_project/steps/step_ui/pause`,
      { method: "POST", headers },
    );
    assert.equal(wrongProjectStep.status, 404);

    const invalidActionStep = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_mc_1/steps/step_ui/destroy`,
      { method: "POST", headers },
    );
    assert.equal(invalidActionStep.status, 400);

    for (const action of ["pause", "resume", "retry", "cancel"] as const) {
      const res = await fetch(
        `${baseUrl}/api/v1/mission-control/goal_mc_1/steps/step_ui/${action}`,
        { method: "POST", headers },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        campaign: { goalRunId: string };
      };
      assert.equal(body.ok, true);
      assert.equal(body.campaign.goalRunId, "goal_mc_1");
    }
    assert.deepEqual(
      stepActions.map((a) => a.action),
      ["pause", "resume", "retry", "cancel"],
    );

    // 5. GET /api/v1/mission-control/:goalRunId/diff is bounded <= 64 KiB & secret-scrubbed.
    const wrongDiff = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_other_project/diff`,
      { headers },
    );
    assert.equal(wrongDiff.status, 404);

    const diffRes = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_mc_1/diff`,
      { headers },
    );
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()) as {
      goalRunId: string;
      baseHeadSha?: string;
      verifiedCommitSha?: string;
      files: Array<{
        path: string;
        status: string;
        additions: number;
        deletions: number;
      }>;
      diffText: string;
      truncated: boolean;
    };
    assert.equal(diff.goalRunId, "goal_mc_1");
    assert.equal(diff.baseHeadSha, baseSha);
    assert.equal(diff.verifiedCommitSha, verifiedSha);
    assert.equal(diff.truncated, true);
    assert.ok(
      Buffer.byteLength(diff.diffText, "utf8") <=
        MAX_MISSION_CONTROL_DIFF_BYTES,
    );
    assert.ok(!diff.diffText.includes("SUPERSECRETKEY1234567890ABCDEF"));
    assert.ok(!diff.diffText.includes(syntheticGhToken));
    assert.ok(!diff.diffText.includes("supersecrettokenvalue1234567890"));
    assert.equal(diff.files.length, 2);
    assert.deepEqual(diff.files[0], {
      path: "src/auth.ts",
      status: "modified",
      additions: 4,
      deletions: 1,
    });
    assert.equal(diff.files[1]?.path, "src/big.txt");
    assert.equal(diff.files[1]?.status, "added");

    // 6. POST /api/v1/mission-control/:goalRunId/merge rejects wrong SHA (409) & accepts exact SHA (200).
    const badShaMerge = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_mc_1/merge`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedCommitSha: "deadbeef00000000000000000000000000000000",
        }),
      },
    );
    assert.equal(badShaMerge.status, 409);
    assert.equal(mergedGoals.length, 0);

    const exactShaMerge = await fetch(
      `${baseUrl}/api/v1/mission-control/goal_mc_1/merge`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedCommitSha: verifiedSha }),
      },
    );
    assert.equal(exactShaMerge.status, 200);
    const mergeBody = (await exactShaMerge.json()) as {
      ok: boolean;
      mergeCommitSha?: string;
      campaign: { status: string };
    };
    assert.equal(mergeBody.ok, true);
    assert.equal(mergeBody.mergeCommitSha, verifiedSha);
    assert.equal(mergeBody.campaign.status, "completed");
    assert.deepEqual(mergedGoals, ["goal_mc_1"]);

    // 7. Chat start validates budgetUsd and engineId fail-closed.
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/chat/start`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Run", budgetUsd: -1 }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/chat/start`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Run", engineId: "untrusted-cli" }),
        })
      ).status,
      400,
    );
    const okBudgetChat = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Run objective",
        chatMode: "orchestrate",
        budgetUsd: 15,
        engineId: "opencode",
      }),
    });
    assert.equal(okBudgetChat.status, 202);
    assert.equal(startedChats[0]?.["budgetUsd"], 15);
    assert.equal(startedChats[0]?.["engineId"], "opencode");

    // Verify secret scrubber directly on private keys.
    const pemHeader = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const pemFooter = ["-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");
    assert.equal(
      scrubDiffSecrets(`${pemHeader}\nMIIE...\n${pemFooter}`),
      "[REDACTED_PRIVATE_KEY]",
    );
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("S01 ephemeral incognito attachments stay strictly in-memory, enforce device/session/local-only isolation, and purge on clear/TTL/revoke/stop", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-s01-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });

  let diskOrDbImports = 0;
  let clearedIncognitoCalls = 0;
  let nowMs = Date.UTC(2026, 11, 6, 9, 0, 0);
  const receivedTurns: Array<{
    prompt: string;
    deviceId?: string;
    ephemeralCount: number;
    mediaType?: string;
  }> = [];

  const runtime = {
    getActiveProjectId: () => undefined,
    codeState: () => ({ workspaces: [], activeWorkspaceId: null }),
    importCompanionAttachment: async () => {
      diskOrDbImports += 1;
      throw new Error("S01 must never write to workspace-files or SQLite!");
    },
    clearIncognitoConversation: () => {
      clearedIncognitoCalls += 1;
      return true;
    },
    loadCompanionChatReceipt: () => undefined,
  };

  let incogSeq = 0;
  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () => runtime,
    getScheduledTaskRuntime: () => ({ list: () => [] }),
    getWorkspaceRuntime: () => ({
      projectCatalogue: () => ({ projects: [] }),
      activeProjectId: () => undefined,
    }),
    now: () => nowMs,
    startChat: async (
      request: { readonly prompt: string; readonly conversationId?: string },
      context?: {
        readonly deviceId: string;
        readonly ephemeralAttachments?: readonly {
          readonly mediaType: string;
        }[];
      },
    ) => {
      incogSeq += 1;
      receivedTurns.push({
        prompt: request.prompt,
        deviceId: context?.deviceId,
        ephemeralCount: context?.ephemeralAttachments?.length ?? 0,
        mediaType: context?.ephemeralAttachments?.[0]?.mediaType,
      });
      return {
        runId: `run_incog_${incogSeq}`,
        conversationId: request.conversationId ?? `incog_sess_${incogSeq}`,
      };
    },
    cancelChat: () => true,
    selectProject: async () => undefined,
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
    now: () => new Date(nowMs),
  });

  try {
    const port = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const pairDevice = async (name: string) => {
      const pairing = auth.issuePairingSession(
        "https://teyrin.example.ts.net",
        "host",
      );
      const res = await fetch(`${baseUrl}/api/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairingCode: pairing.payload.pairingCode,
          deviceName: name,
          platform: "android",
          appVersion: "1.2.0",
        }),
      });
      return (await res.json()) as { deviceId: string; accessToken: string };
    };

    const devA = await pairDevice("Device A");
    const devB = await pairDevice("Device B");
    const headersA = {
      Authorization: `Bearer ${devA.accessToken}`,
      "Content-Type": "application/json",
    };
    const headersB = {
      Authorization: `Bearer ${devB.accessToken}`,
      "Content-Type": "application/json",
    };

    // 1. Unauthenticated upload rejected (401).
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/incognito/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: "secret.txt",
            mimeType: "text/plain",
            dataBase64: Buffer.from("top secret").toString("base64"),
          }),
        })
      ).status,
      401,
    );

    // 2. Rejects disallowed MIME, standard conversationId, and oversized (>8 MiB).
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/incognito/attachments`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            fileName: "payload.exe",
            mimeType: "application/x-msdownload",
            dataBase64: Buffer.from("MZ").toString("base64"),
          }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/incognito/attachments`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            fileName: "note.txt",
            mimeType: "text/plain",
            dataBase64: Buffer.from("hello").toString("base64"),
            conversationId: "conv_standard_1",
          }),
        })
      ).status,
      400,
    );

    // 3. Valid upload returns 201 and never touches workspace-files/SQLite.
    const uploadRes = await fetch(`${baseUrl}/api/v1/incognito/attachments`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        fileName: "private-note.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("Strictly ephemeral note").toString("base64"),
      }),
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json()) as {
      ephemeralAttachmentId: string;
      fileName: string;
      mediaType: string;
      sizeBytes: number;
    };
    assert.ok(uploaded.ephemeralAttachmentId.startsWith("einc_"));
    assert.equal(uploaded.fileName, "private-note.txt");
    assert.equal(uploaded.mediaType, "text/plain");
    assert.equal(uploaded.sizeBytes, 23);
    assert.equal(diskOrDbImports, 0);

    // 4. Normal (non-incognito) chat MUST reject ephemeralAttachmentIds with 400.
    const normalChatReject = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        prompt: "Read this in normal chat",
        ephemeralAttachmentIds: [uploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(normalChatReject.status, 400);

    // 5. Cross-device access MUST be rejected with 400.
    const crossDeviceReject = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({
        prompt: "Steal attachment",
        privacyMode: "incognito",
        ephemeralAttachmentIds: [uploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(crossDeviceReject.status, 400);

    // 6. Local-only incognito rejects explicit cloud route (400).
    const cloudRouteReject = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        prompt: "Send to cloud",
        privacyMode: "incognito",
        incognitoLocalOnly: true,
        routeId: "openai",
        ephemeralAttachmentIds: [uploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(cloudRouteReject.status, 400);

    // 7. Originating device + incognito local-only + local route succeeds (202).
    const okIncogRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        prompt: "Summarise this note locally",
        privacyMode: "incognito",
        incognitoLocalOnly: true,
        routeId: "ollama",
        ephemeralAttachmentIds: [uploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(okIncogRes.status, 202);
    const okIncog = (await okIncogRes.json()) as { conversationId: string };
    assert.equal(receivedTurns.length, 1);
    assert.equal(receivedTurns[0]?.ephemeralCount, 1);
    assert.equal(receivedTurns[0]?.mediaType, "text/plain");
    assert.ok(receivedTurns[0]?.prompt.includes("Strictly ephemeral note"));
    assert.equal(diskOrDbImports, 0);

    // 8. Clear incognito purges the bound ephemeral attachment immediately.
    const clearRes = await fetch(`${baseUrl}/api/v1/incognito/clear`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ conversationId: okIncog.conversationId }),
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearedIncognitoCalls, 1);

    const reuseAfterClear = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        prompt: "Reuse cleared attachment",
        privacyMode: "incognito",
        ephemeralAttachmentIds: [uploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(reuseAfterClear.status, 400);

    // 9. TTL auto-expiry (15 min) purges attachments automatically.
    const ttlUploadRes = await fetch(
      `${baseUrl}/api/v1/incognito/attachments`,
      {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          fileName: "expiring.png",
          mimeType: "image/png",
          dataBase64: Buffer.from("png-bytes").toString("base64"),
        }),
      },
    );
    assert.equal(ttlUploadRes.status, 201);
    const ttlUploaded = (await ttlUploadRes.json()) as {
      ephemeralAttachmentId: string;
    };
    nowMs += EPHEMERAL_INCOGNITO_ATTACHMENT_TTL_MS + 1;
    const expiredUse = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        prompt: "Use expired",
        privacyMode: "incognito",
        ephemeralAttachmentIds: [ttlUploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(expiredUse.status, 400);

    // 10. Device revocation purges all ephemeral attachments for that device.
    const revokeUploadRes = await fetch(
      `${baseUrl}/api/v1/incognito/attachments`,
      {
        method: "POST",
        headers: headersB,
        body: JSON.stringify({
          fileName: "devb.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("dev b secret").toString("base64"),
        }),
      },
    );
    assert.equal(revokeUploadRes.status, 201);
    const revokeUploaded = (await revokeUploadRes.json()) as {
      ephemeralAttachmentId: string;
    };
    server.disconnectDevice(devB.deviceId);
    const afterRevokeUse = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({
        prompt: "Use after revoke",
        privacyMode: "incognito",
        ephemeralAttachmentIds: [revokeUploaded.ephemeralAttachmentId],
      }),
    });
    assert.equal(afterRevokeUse.status, 400);

    // Direct store unit check: > 8 MiB rejected & clearAll zeroes/purges.
    const store = new EphemeralIncognitoAttachmentStoreV1(() => nowMs);
    assert.throws(
      () =>
        store.store({
          deviceId: "dev_1",
          fileName: "huge.png",
          mimeType: "image/png",
          dataBase64: Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString("base64"),
        }),
      /8 MiB/u,
    );
    store.store({
      deviceId: "dev_1",
      fileName: "ok.txt",
      mimeType: "text/plain",
      dataBase64: Buffer.from("hello").toString("base64"),
    });
    assert.equal(store.size, 1);
    assert.equal(store.clearAll(), 1);
    assert.equal(store.size, 0);
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

function createMemoryPrincipalState(): FounderPrincipalStateStore {
  const store = new Map<string, unknown>();
  return {
    load<T>(resource: string): T | undefined {
      return store.get(resource) as T | undefined;
    },
    loadResult<T>(resource: string) {
      if (!store.has(resource)) return { status: "absent" as const };
      return {
        status: "present" as const,
        value: store.get(resource) as T,
      };
    },
    save<T>(resource: string, payload: T): void {
      store.set(resource, structuredClone(payload));
    },
  };
}

function sseTextResponse(model: string, text: string): Response {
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
      usage: { completion_tokens: 8, prompt_tokens: 24, total_tokens: 32 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

for (const memory of ["on", "off"] as const) {
  test(`A6 real-runtime companion project & attachment isolation (S02, S06, S07, S01), memory ${memory}`, () =>
    verifyCompanionIsolation(memory));
}

async function verifyCompanionIsolation(memory: "on" | "off") {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-comp-iso-"));
  const scope = {
    tenantId: "tenant_comp_iso",
    userId: "user_comp_iso",
    workspaceId: "workspace_comp_iso",
  } as const;
  const session: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: "2026-12-06T12:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "device_comp_iso",
    expiresAt: "2099-12-06T12:00:00.000Z",
    processInstanceId: "process_comp_iso",
    scope,
    sessionId: "session_comp_iso",
    transport: "electron-ipc",
  };
  const testEncryption: FounderRuntimeEncryption = {
    decryptString: (buffer) => buffer.toString("utf8"),
    encryptString: (plainText) => Buffer.from(plainText, "utf8"),
    isEncryptionAvailable: () => true,
  };
  const principalState = createMemoryPrincipalState();
  const projectRepo = new ProjectCatalogueRepository(
    principalState,
    scope.workspaceId,
  );
  const createdA = projectRepo.create({
    expectedRevision: 1,
    idempotencyKey: "proj_a_create",
    name: "Project Alpha",
  });
  const createdB = projectRepo.create({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "proj_b_create",
    name: "Project Beta",
  });
  const createdArchived = projectRepo.create({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "proj_arch_create",
    name: "Project Archived",
  });
  projectRepo.select({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "proj_a_select",
    projectId: createdA.project.id,
  });
  projectRepo.archive({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "proj_arch_archive",
    projectId: createdArchived.project.id,
  });

  const projA = createdA.project.id;
  const projB = createdB.project.id;
  const projArchived = createdArchived.project.id;

  const providerCalls: Array<{
    readonly bodyText: string;
    readonly model: string | undefined;
  }> = [];
  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    principalState,
    1,
    projA,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const bodyText = String(init?.body ?? "{}");
            const parsed = JSON.parse(bodyText) as { readonly model?: string };
            providerCalls.push({ bodyText, model: parsed.model });
            return sseTextResponse(
              parsed.model ?? "gpt-6-luna",
              "Verified project-scoped reply.",
            );
          },
          policy,
        }),
      encryption: testEncryption,
    },
  );

  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(dir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });

  runtime.setAutomaticMemoryPreference(memory);
  let desktopSelectProjectCalls = 0;
  const pendingCompletions: Promise<void>[] = [];

  const startChat: CompanionBridgeDependenciesV1["startChat"] = async (
    request,
    _context,
    receipt,
  ) => {
    const targetProjectId =
      request.projectId === undefined
        ? runtime.getActiveProjectId()
        : request.projectId === "workspace_root"
          ? undefined
          : request.projectId;
    const scopedProjectValue =
      request.projectId !== undefined ? (targetProjectId ?? null) : undefined;
    if (request.privacyMode !== "incognito") {
      assertCompanionCodeWorkspace(
        request.codeWorkspaceId,
        runtime.codeState(scopedProjectValue).workspaces,
      );
    }
    const chatMode = await resolveCompanionChatMode(
      request,
      !request.chatMode &&
        request.privacyMode !== "incognito" &&
        request.codeWorkspaceId === undefined &&
        request.conversationId
        ? runtime.getConversationSummaries(false, scopedProjectValue)
        : undefined,
    );
    if (request.privacyMode === "incognito") {
      if (request.conversationId) {
        runtime.assertConversationContinuation(request.conversationId);
      }
      const execution = runtime.prepareChatExecution({
        ...(request.conversationId
          ? { conversationId: request.conversationId }
          : {}),
        ...(request.incognitoLocalOnly ? { incognitoLocalOnly: true } : {}),
        privacyMode: "incognito",
        prompt: request.prompt,
        chatMode,
        ...(request.routeId ? { routeId: request.routeId } : {}),
        ...(request.modelId ? { modelId: request.modelId } : {}),
      });
      const runPromise = (async () => {
        for await (const event of runtime.streamChat(
          {
            conversationId: execution.conversationId,
            ...(request.incognitoLocalOnly ? { incognitoLocalOnly: true } : {}),
            privacyMode: "incognito",
            prompt: request.prompt,
            chatMode,
            ...(request.routeId ? { routeId: request.routeId } : {}),
            ...(request.modelId ? { modelId: request.modelId } : {}),
          },
          undefined,
          { execution },
        )) {
          assert.ok(event);
        }
      })();
      pendingCompletions.push(runPromise);
      return execution;
    }
    const chatInput = withMainConversationId(
      {
        ...(request.conversationId
          ? { conversationId: request.conversationId }
          : {}),
        ...(scopedProjectValue !== undefined
          ? { projectId: scopedProjectValue }
          : {}),
        ...(request.codeWorkspaceId !== undefined
          ? { codeWorkspaceId: request.codeWorkspaceId }
          : {}),
        ...(request.attachmentIds?.length
          ? { attachmentIds: request.attachmentIds }
          : {}),
        prompt: request.prompt,
        chatMode,
        ...(request.routeId ? { routeId: request.routeId } : {}),
        ...(request.modelId ? { modelId: request.modelId } : {}),
      },
      (conversationId) =>
        runtime.assertConversationContinuation(
          conversationId,
          scopedProjectValue,
        ),
    );
    const execution = runtime.prepareChatExecution(chatInput, receipt);
    const runPromise = (async () => {
      for await (const event of runtime.streamChat(
        {
          conversationId: execution.conversationId,
          ...(scopedProjectValue !== undefined
            ? { projectId: scopedProjectValue }
            : {}),
          ...(request.codeWorkspaceId !== undefined
            ? { codeWorkspaceId: request.codeWorkspaceId }
            : {}),
          ...(request.attachmentIds?.length
            ? { attachmentIds: request.attachmentIds }
            : {}),
          prompt: request.prompt,
          chatMode,
          ...(request.routeId ? { routeId: request.routeId } : {}),
          ...(request.modelId ? { modelId: request.modelId } : {}),
        },
        undefined,
        { execution },
      )) {
        assert.ok(event);
      }
    })();
    pendingCompletions.push(runPromise);
    return execution;
  };

  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () => runtime,
    getScheduledTaskRuntime: () => ({ list: () => [] }),
    getWorkspaceRuntime: () => ({
      activeProjectId: () => projectRepo.getCatalogue().selectedProjectId,
      projectCatalogue: () => projectRepo.safeCatalogue(),
    }),
    hasActiveChatRuns: () => true,
    selectProject: async () => {
      desktopSelectProjectCalls += 1;
    },
    startChat,
    cancelChat: () => true,
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });

  try {
    await runtime.configureProvider(
      "openai",
      "sk-openai-test-key-12345678901234567890",
    );
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });

    const knowledgeFile = await runtime.importPastedText({
      destination: "workspace_knowledge",
      name: "project-a-kb.txt",
      text: "Shared knowledge in Project A",
    });

    const port = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const pairing = auth.issuePairingSession(
      "https://teyrin.example.ts.net",
      "host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 9",
        platform: "android",
        appVersion: "1.2.0",
      }),
    });
    const paired = (await pairRes.json()) as { accessToken: string };
    const headers = {
      Authorization: `Bearer ${paired.accessToken}`,
      "Content-Type": "application/json",
    };

    // 1. S02: Uploading attachments binds each file and reserved conversation to its exact projectId.
    const uploadARes = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fileName: "alpha-secret.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("ALPHA_ONLY_SECRET_TEXT").toString("base64"),
        projectId: projA,
      }),
    });
    assert.equal(uploadARes.status, 201);
    const uploadA = (await uploadARes.json()) as {
      fileId: string;
      conversationId: string;
    };

    const uploadB1Res = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fileName: "beta-spec.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("BETA_SPEC_CONTENT_42").toString("base64"),
        projectId: projB,
      }),
    });
    assert.equal(uploadB1Res.status, 201);
    const uploadB1 = (await uploadB1Res.json()) as {
      fileId: string;
      conversationId: string;
    };

    const uploadB2Res = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fileName: "beta-other.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("BETA_OTHER_CONV_TEXT").toString("base64"),
        projectId: projB,
      }),
    });
    assert.equal(uploadB2Res.status, 201);
    const uploadB2 = (await uploadB2Res.json()) as {
      fileId: string;
      conversationId: string;
    };

    const uploadRootRes = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fileName: "root-note.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("ROOT_PROJECT_NOTE").toString("base64"),
        projectId: "workspace_root",
      }),
    });
    assert.equal(uploadRootRes.status, 201);
    const uploadRoot = (await uploadRootRes.json()) as {
      fileId: string;
      conversationId: string;
    };

    // Desktop active project A's file listing must ONLY see projA files, never fileB or fileRoot!
    const desktopFiles = runtime.listWorkspaceFiles();
    assert.ok(desktopFiles.some((f) => f.fileId === uploadA.fileId));
    assert.ok(!desktopFiles.some((f) => f.fileId === uploadB1.fileId));
    assert.ok(!desktopFiles.some((f) => f.fileId === uploadRoot.fileId));
    assert.equal(
      desktopFiles.find((f) => f.fileId === uploadA.fileId)?.projectId,
      projA,
    );
    assert.equal(runtime.getActiveProjectId(), projA);

    // Uploading to a Project A conversation while claiming projectId = projB fails closed.
    const crossUploadRes = await fetch(`${baseUrl}/api/v1/attachments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fileName: "hijack.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("hijack").toString("base64"),
        conversationId: uploadA.conversationId,
        projectId: projB,
      }),
    });
    assert.equal(crossUploadRes.status, 400);

    // 2. S06: Selecting projB on companion updates companion state without changing desktop active project A.
    const selectBRes = await fetch(
      `${baseUrl}/api/v1/projects/${projB}/select`,
      { method: "POST", headers },
    );
    assert.equal(selectBRes.status, 200);
    const selectBBody = (await selectBRes.json()) as {
      activeProjectId: string;
    };
    assert.equal(selectBBody.activeProjectId, projB);
    assert.equal(projectRepo.getCatalogue().selectedProjectId, projA);
    assert.equal(runtime.getActiveProjectId(), projA);
    assert.equal(desktopSelectProjectCalls, 0);

    // 3. S07: Starting a companion chat for projB while desktop is on projA runs in projB without changing projA.
    const startBRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Read my attached beta spec file.",
        projectId: projB,
        conversationId: uploadB1.conversationId,
        attachmentIds: [uploadB1.fileId],
        chatMode: "ask",
        routeId: "openai",
        modelId: "gpt-6-luna",
      }),
    });
    assert.equal(startBRes.status, 202);
    const startB = (await startBRes.json()) as {
      runId: string;
      conversationId: string;
    };
    assert.equal(startB.conversationId, uploadB1.conversationId);
    await Promise.all(pendingCompletions.splice(0));

    // Verify model call saw BETA_SPEC_CONTENT_42 and NEVER saw ALPHA_ONLY_SECRET_TEXT.
    // A configured local model can separately extract memories from the
    // ordinary prompt. Never let that background call hide a scope leak.
    const chatRequests = () =>
      providerCalls.filter(({ model }) => model === "gpt-6-luna");
    assert.equal(chatRequests().length, 1);
    assert.ok(chatRequests()[0]?.bodyText.includes("BETA_SPEC_CONTENT_42"));
    assert.ok(
      providerCalls.every(
        ({ bodyText }) => !bodyText.includes("ALPHA_ONLY_SECRET_TEXT"),
      ),
    );

    // Verify desktop active project is still projA and desktop conversations do not include convB1.
    assert.equal(runtime.getActiveProjectId(), projA);
    assert.equal(projectRepo.getCatalogue().selectedProjectId, projA);
    assert.equal(desktopSelectProjectCalls, 0);
    assert.ok(
      !runtime
        .getConversationSummaries(false)
        .some((c) => c.id === uploadB1.conversationId),
    );
    await assert.rejects(
      () => runtime.getConversation(uploadB1.conversationId),
      /unavailable/u,
    );

    // Reading convB1 via companion GET /api/v1/conversations/:id succeeds cross-project without mutating projA!
    const getConvBRes = await fetch(
      `${baseUrl}/api/v1/conversations/${uploadB1.conversationId}`,
      { headers },
    );
    assert.equal(getConvBRes.status, 200);
    const convBDetail = (await getConvBRes.json()) as {
      id: string;
      projectId?: string;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(convBDetail.id, uploadB1.conversationId);
    assert.equal(convBDetail.projectId, projB);
    assert.equal(convBDetail.messages.length, 2);
    assert.equal(
      convBDetail.messages[1]?.content,
      "Verified project-scoped reply.",
    );
    assert.equal(runtime.getActiveProjectId(), projA);
    assert.equal(desktopSelectProjectCalls, 0);

    // 4. S07 Fail-closed attachment ownership checks:
    // (a) Project A attachment in Project B chat -> 400.
    const crossProjAttachmentRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Try stealing project A file",
        projectId: projB,
        conversationId: uploadB1.conversationId,
        attachmentIds: [uploadA.fileId],
      }),
    });
    assert.equal(crossProjAttachmentRes.status, 400);

    // (b) Project B attachment from convB2 in convB1 -> 400.
    const foreignConvAttachmentRes = await fetch(
      `${baseUrl}/api/v1/chat/start`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: "Try stealing another conv file",
          projectId: projB,
          conversationId: uploadB1.conversationId,
          attachmentIds: [uploadB2.fileId],
        }),
      },
    );
    assert.equal(foreignConvAttachmentRes.status, 400);

    // (c) Root attachment in Project B chat -> 400.
    const rootAttachmentInBRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Try stealing root file",
        projectId: projB,
        conversationId: uploadB1.conversationId,
        attachmentIds: [uploadRoot.fileId],
      }),
    });
    assert.equal(rootAttachmentInBRes.status, 400);

    // (d) workspace_knowledge file in attachmentIds -> 400.
    const kbAttachmentRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Try passing kb file as attachmentId",
        projectId: projA,
        conversationId: uploadA.conversationId,
        attachmentIds: [knowledgeFile.file.fileId],
      }),
    });
    assert.equal(kbAttachmentRes.status, 400);

    // (e) Project A conversationId with projectId = projB -> 400.
    const crossConvRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Cross conv",
        projectId: projB,
        conversationId: uploadA.conversationId,
      }),
    });
    assert.equal(crossConvRes.status, 400);

    // (f) Archived project -> 400.
    const archivedProjRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Archived",
        projectId: projArchived,
      }),
    });
    assert.equal(archivedProjRes.status, 400);

    // (g) Direct runtime prepareChatExecution rejects cross-project attachmentIds.
    assert.throws(
      () =>
        runtime.prepareChatExecution({
          attachmentIds: [uploadA.fileId],
          conversationId: uploadB1.conversationId,
          projectId: projB,
          prompt: "Direct bypass attempt",
        }),
      /not available in this conversation and project/u,
    );
    assert.throws(
      () =>
        assertFounderChatInput({
          attachmentIds: ["einc_fake"],
          conversationId: uploadB1.conversationId,
          prompt: "Incognito attachment ID bypass attempt",
        }),
      /invalid/u,
    );

    // 5. S01 incognito attachment isolation remains strictly in-memory even after project B chats.
    const incogUploadRes = await fetch(
      `${baseUrl}/api/v1/incognito/attachments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          fileName: "ephemeral.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("EPHEMERAL_PRIVATE_TEXT").toString("base64"),
        }),
      },
    );
    assert.equal(incogUploadRes.status, 201);
    const incogUpload = (await incogUploadRes.json()) as {
      ephemeralAttachmentId: string;
    };

    // Standard chat rejects ephemeral incognito attachment IDs.
    const eincInStandardRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Use einc in standard",
        projectId: projB,
        conversationId: uploadB1.conversationId,
        attachmentIds: [incogUpload.ephemeralAttachmentId],
      }),
    });
    assert.equal(eincInStandardRes.status, 400);

    // Incognito chat succeeds with ephemeral attachment and writes nothing to SQLite/workspace-files.
    const beforeDesktopFilesCount = runtime.listWorkspaceFiles().length;
    const beforeProjBConvsCount = runtime.getConversationSummaries(
      false,
      projB,
    ).length;
    const incogChatRes = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Read my private note",
        privacyMode: "incognito",
        ephemeralAttachmentIds: [incogUpload.ephemeralAttachmentId],
        routeId: "openai",
        modelId: "gpt-6-luna",
      }),
    });
    assert.equal(incogChatRes.status, 202);
    await Promise.all(pendingCompletions.splice(0));

    const chats = chatRequests();
    assert.equal(chats.length, 2);
    assert.ok(chats[1]?.bodyText.includes("EPHEMERAL_PRIVATE_TEXT"));
    assert.ok(chats[1]?.bodyText.includes("Read my private note"));
    for (const call of providerCalls) {
      const body = call.bodyText;
      assert.ok(!body.includes("ALPHA_ONLY_SECRET_TEXT"));
      if (call !== chats[1]) {
        assert.ok(!body.includes("EPHEMERAL_PRIVATE_TEXT"));
        assert.ok(!body.includes("Read my private note"));
      }
      if (call !== chats[0]) assert.ok(!body.includes("BETA_SPEC_CONTENT_42"));
      if (!chats.includes(call)) {
        assert.equal(memory, "on");
        assert.ok(body.includes("You pick out durable facts about the person"));
        assert.ok(body.includes("Read my attached beta spec file."));
      }
    }
    assert.equal(runtime.listWorkspaceFiles().length, beforeDesktopFilesCount);
    assert.equal(
      runtime.getConversationSummaries(false, projB).length,
      beforeProjBConvsCount,
    );
    assert.equal(runtime.getActiveProjectId(), projA);
    assert.equal(desktopSelectProjectCalls, 0);
  } finally {
    await server.stop();
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

test("H1: decideApproval rejects always_allow for code.host_run* and non-always-allowable keys, and requires payloadDigest", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-h1-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });
  const broker = new ApprovalBrokerV1();
  const bridge = createCompanionRuntimeBridge({
    approvalBroker: broker,
    getFounderRuntime: () =>
      ({
        getActiveProjectId: () => undefined,
        codeState: () => ({ workspaces: [], activeWorkspaceId: null }),
        loadCompanionChatReceipt: () => undefined,
      }) as unknown as FounderDesktopRuntime,
    getScheduledTaskRuntime: () => ({ list: () => [] }) as never,
    getWorkspaceRuntime: () =>
      ({
        activeProjectId: () => undefined,
        projectCatalogue: () => ({ projects: [] }),
      }) as never,
    startChat: (async () => ({ runId: "r1", conversationId: "c1" })) as never,
    cancelChat: () => true,
  });
  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel H1",
        platform: "android",
        appVersion: "1.0.0",
      }),
    });
    const paired = (await pairRes.json()) as { accessToken: string };
    const headers = {
      Authorization: `Bearer ${paired.accessToken}`,
      "Content-Type": "application/json",
    };

    for (const [index, toolName] of [
      "code.host_run:ws_abc123",
      "computer.click",
      "browser.click",
      "github.create_pull_request",
    ].entries()) {
      const pendingPromise = broker.requestApproval({
        destination: "test-dest",
        fields: [{ label: "Command", value: "echo hi" }],
        kind: "code.host_run",
        payload: { cmd: "echo hi", index },
        question: `Approve ${toolName}?`,
        toolCallId: `tc_h1_${index}`,
        toolName,
      });
      const view = toCompanionApprovalView(broker.listPending()[0]!);
      assert.equal(view.allowAlwaysPermitted, false, toolName);

      // Missing payloadDigest is rejected even for allow_once.
      await assert.rejects(
        () => bridge.decideApproval(view.approvalId, "allow_once"),
        /digest is required/u,
      );
      await assert.rejects(
        () => bridge.decideApproval(view.approvalId, "allow_once", "   "),
        /digest is required/u,
      );
      const httpMissingDigest = await fetch(
        `${baseUrl}/api/v1/approvals/${view.approvalId}/decide`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ decision: "allow_once" }),
        },
      );
      assert.equal(httpMissingDigest.status, 400);

      // always_allow must fail closed on phone for code.host_run* and non-always-allowable tools.
      await assert.rejects(
        () =>
          bridge.decideApproval(
            view.approvalId,
            "always_allow",
            view.payloadDigest,
          ),
        /cannot be set to unscoped always-allow/u,
      );
      const httpAlwaysAllow = await fetch(
        `${baseUrl}/api/v1/approvals/${view.approvalId}/decide`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            decision: "always_allow",
            payloadDigest: view.payloadDigest,
          }),
        },
      );
      assert.equal(httpAlwaysAllow.status, 400);

      // Cleanly resolve with allow_once + valid payloadDigest.
      const httpAllowOnce = await fetch(
        `${baseUrl}/api/v1/approvals/${view.approvalId}/decide`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            decision: "allow_once",
            payloadDigest: view.payloadDigest,
          }),
        },
      );
      assert.equal(httpAllowOnce.status, 200);
      assert.equal((await pendingPromise).approved, true);
    }
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("M4: rotated companion tokens persist across desktop restart and never revive superseded original tokens", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-m4-"));
  const vaultPath = join(tempDir, "devices.enc");
  let currentNowMs = Date.parse("2026-12-01T10:00:00.000Z");
  const codec = {
    encrypt: (buf: Buffer) => Buffer.from(buf).reverse(),
    decrypt: (buf: Buffer) => Buffer.from(buf).reverse(),
  };
  const makeServer = async (auth: CompanionAuthStoreV1) =>
    CompanionServerV1.create({
      auth,
      port: 0,
      pingIntervalMs: 0,
      tokenTtlMs: 60 * 60 * 1_000,
      now: () => new Date(currentNowMs),
      bridge: {
        getHostName: () => "teyrin-host",
        listModels: async () => [],
        listConversations: async () => [],
        getConversation: async () => null,
        renameConversation: async () => undefined,
        setConversationPinned: async () => undefined,
        deleteConversation: async () => undefined,
        startChat: async () => ({ conversationId: "c1", runId: "r1" }),
        cancelChat: async () => true,
        uploadAttachment: async (req) => ({
          fileId: "f1",
          fileName: req.fileName,
        }),
        downloadArtifact: async () => null,
        listProjects: async () => ({
          activeProjectId: "workspace_root",
          projects: [],
        }),
        selectProject: async () => undefined,
        listPendingApprovals: () => [],
        decideApproval: async () => undefined,
        listBriefings: async () => [],
        runBriefingNow: async () => ({ started: true }),
      },
    });

  const auth1 = await CompanionAuthStoreV1.create({
    vaultPath,
    ...codec,
    now: () => new Date(currentNowMs),
  });
  const server1 = await makeServer(auth1);
  let server2: CompanionServerV1 | undefined;
  try {
    const port1 = await server1.start();
    const base1 = `http://127.0.0.1:${port1}`;
    const pairing = auth1.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "teyrin-host",
    );
    const pairRes = await fetch(`${base1}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel M4",
        platform: "android",
        appVersion: "1.0.0",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as {
      accessToken: string;
      deviceId: string;
    };

    currentNowMs += 30 * 60 * 1_000;
    const renewRes = await fetch(`${base1}/api/v1/token/renew`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(renewRes.status, 200);
    const renewed1 = (await renewRes.json()) as {
      accessToken: string;
      expiresAt: string;
    };
    assert.equal(renewed1.expiresAt, "2026-12-01T11:30:00.000Z");
    await server1.stop();

    // Simulate desktop restart by creating a fresh CompanionAuthStoreV1 + CompanionServerV1 from disk.
    const auth2 = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });
    server2 = await makeServer(auth2);
    const port2 = await server2.start();
    const base2 = `http://127.0.0.1:${port2}`;

    const revivedOriginal = await fetch(`${base2}/api/v1/models`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(
      revivedOriginal.status,
      401,
      "superseded original token must NEVER revive after desktop restart",
    );

    const bootAfterRestart = await fetch(`${base2}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${renewed1.accessToken}` },
    });
    assert.equal(bootAfterRestart.status, 200);
    const bootJson = (await bootAfterRestart.json()) as {
      tokenExpiresAt?: string;
    };
    assert.equal(bootJson.tokenExpiresAt, renewed1.expiresAt);

    // /api/v1/auth/renew also persists rotation across restart.
    currentNowMs += 20 * 60 * 1_000;
    const renew2Res = await fetch(`${base2}/api/v1/auth/renew`, {
      method: "POST",
      headers: { Authorization: `Bearer ${renewed1.accessToken}` },
    });
    assert.equal(renew2Res.status, 200);
    const renewed2 = (await renew2Res.json()) as {
      accessToken: string;
      expiresAt: string;
    };
    await server2.stop();

    const auth3 = await CompanionAuthStoreV1.create({
      vaultPath,
      ...codec,
      now: () => new Date(currentNowMs),
    });
    server2 = await makeServer(auth3);
    const port3 = await server2.start();
    const base3 = `http://127.0.0.1:${port3}`;

    assert.equal(
      (
        await fetch(`${base3}/api/v1/models`, {
          headers: { Authorization: `Bearer ${renewed1.accessToken}` },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${base3}/api/v1/models`, {
          headers: { Authorization: `Bearer ${renewed2.accessToken}` },
        })
      ).status,
      200,
    );
    currentNowMs += 61 * 60 * 1_000;
    const expiredRes = await fetch(`${base3}/api/v1/models`, {
      headers: { Authorization: `Bearer ${renewed2.accessToken}` },
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(
      ((await expiredRes.json()) as { code?: string }).code,
      "token_expired",
    );
  } finally {
    await server1.stop().catch(() => undefined);
    await server2?.stop().catch(() => undefined);
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("L4: companion project/workspace overrides are scoped per deviceId and scrubDiffSecrets redacts JWT/glpat/npm/sk_live/sk_test/URL credentials", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-l4-"));
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });
  const startedProjects: Array<string | undefined> = [];
  const runtime = {
    getActiveProjectId: () => "proj_a",
    getProviderState: async () => ({ profiles: [] }),
    listLocalClis: async () => [],
    getConversationSummaries: () => [],
    getConversations: () => [],
    loadCompanionChatReceipt: () => undefined,
    codeState: (projectId?: string | null) => {
      if (!projectId) return { workspaces: [] };
      const p = projectId === undefined ? "proj_a" : projectId;
      if (p === "proj_b") {
        return {
          activeWorkspaceId: "ws_bbbbbbbbbbbb",
          workspaces: [
            {
              id: "ws_bbbbbbbbbbbb",
              name: "Repo B",
              projectId: "proj_b",
              source: {
                kind: "folder",
                hostPath: "/tmp/repo-b",
                label: "repo-b",
              },
              mode: "direct",
              execution: "sandbox",
              hostPath: "/tmp/repo-b",
              hostCapable: false,
            },
          ],
        };
      }
      return {
        activeWorkspaceId: "ws_aaaaaaaaaaaa",
        workspaces: [
          {
            id: "ws_aaaaaaaaaaaa",
            name: "Repo A1",
            projectId: "proj_a",
            source: {
              kind: "folder",
              hostPath: "/tmp/repo-a1",
              label: "repo-a1",
            },
            mode: "direct",
            execution: "sandbox",
            hostPath: "/tmp/repo-a1",
            hostCapable: false,
          },
          {
            id: "ws_a2a2a2a2a2a2",
            name: "Repo A2",
            projectId: "proj_a",
            source: {
              kind: "folder",
              hostPath: "/tmp/repo-a2",
              label: "repo-a2",
            },
            mode: "direct",
            execution: "sandbox",
            hostPath: "/tmp/repo-a2",
            hostCapable: false,
          },
        ],
      };
    },
  };
  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () => runtime as unknown as FounderDesktopRuntime,
    getScheduledTaskRuntime: () => ({ list: () => [] }) as never,
    getWorkspaceRuntime: () =>
      ({
        activeProjectId: () => "proj_a",
        projectCatalogue: () => ({
          revision: 1,
          selectedProjectId: "proj_a",
          projects: [
            {
              id: "proj_a",
              name: "Proj A",
              status: "active",
              updatedAt: "2026-12-06T08:00:00.000Z",
            },
            {
              id: "proj_b",
              name: "Proj B",
              status: "active",
              updatedAt: "2026-12-06T08:01:00.000Z",
            },
          ],
        }),
      }) as never,
    startChat: (async (req: { readonly projectId?: string }) => {
      startedProjects.push(req.projectId);
      return {
        runId: `run_${startedProjects.length}`,
        conversationId: "conv_1",
      };
    }) as never,
    cancelChat: () => true,
  });
  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pairDevice = async (name: string) => {
      const pairing = auth.issuePairingSession(
        "https://teyrin-host.example.ts.net",
        "teyrin-host",
      );
      const res = await fetch(`${baseUrl}/api/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairingCode: pairing.payload.pairingCode,
          deviceName: name,
          platform: "android",
          appVersion: "1.0.0",
        }),
      });
      const json = (await res.json()) as { accessToken: string };
      return {
        Authorization: `Bearer ${json.accessToken}`,
        "Content-Type": "application/json",
      };
    };
    const headersA = await pairDevice("Phone A");
    const headersB = await pairDevice("Phone B");

    // Device A selects Project B. Device B remains at No project.
    const selB = await fetch(`${baseUrl}/api/v1/projects/proj_b/select`, {
      method: "POST",
      headers: headersA,
    });
    assert.equal(selB.status, 200);
    assert.equal(
      ((await selB.json()) as { activeProjectId: string }).activeProjectId,
      "proj_b",
    );

    const projAForB = (await (
      await fetch(`${baseUrl}/api/v1/projects`, { headers: headersB })
    ).json()) as {
      activeProjectId: string;
      activeCodeWorkspaceId: string | null;
    };
    assert.equal(projAForB.activeProjectId, "workspace_root");
    assert.equal(projAForB.activeCodeWorkspaceId, null);
    const generalStart = await fetch(`${baseUrl}/api/v1/chat/start`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ prompt: "General chat" }),
    });
    assert.equal(generalStart.status, 202);
    assert.deepEqual(startedProjects, ["workspace_root"]);

    const selectedA = await fetch(`${baseUrl}/api/v1/projects/proj_a/select`, {
      method: "POST",
      headers: headersB,
    });
    assert.equal(selectedA.status, 200);

    // Device B selects ws_a2a2a2a2a2a2 in proj_a; Device A switches back to proj_a and still sees ws_aaaaaaaaaaaa.
    await fetch(`${baseUrl}/api/v1/code-workspaces/select`, {
      method: "POST",
      headers: headersB,
      body: JSON.stringify({ codeWorkspaceId: "ws_a2a2a2a2a2a2" }),
    });
    // Before switching back, Device A's chat starts in proj_b while Device B's chat starts in proj_a.
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/chat/start`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ prompt: "Device A turn" }),
        })
      ).status,
      202,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/chat/start`, {
          method: "POST",
          headers: headersB,
          body: JSON.stringify({ prompt: "Device B turn" }),
        })
      ).status,
      202,
    );
    assert.deepEqual(startedProjects, ["workspace_root", "proj_b", "proj_a"]);

    await fetch(`${baseUrl}/api/v1/projects/proj_a/select`, {
      method: "POST",
      headers: headersA,
    });
    const cwForA = (await (
      await fetch(`${baseUrl}/api/v1/code-workspaces`, { headers: headersA })
    ).json()) as { activeCodeWorkspaceId: string | null };
    const cwForB = (await (
      await fetch(`${baseUrl}/api/v1/code-workspaces`, { headers: headersB })
    ).json()) as { activeCodeWorkspaceId: string | null };
    assert.equal(cwForA.activeCodeWorkspaceId, "ws_aaaaaaaaaaaa");
    assert.equal(cwForB.activeCodeWorkspaceId, "ws_a2a2a2a2a2a2");

    // Verify expanded scrubDiffSecrets redactions.
    const jwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ1c2VyXzEyMyJ9",
      "signatureValue12345",
    ].join(".");
    const glpat = ["glpat", "AbCdEfGhIjKlMnOpQrSt"].join("-");
    const npmTok = ["npm", "1234567890abcdef1234567890abcdef"].join("_");
    const stripeLive = ["sk", "live", "51AbCdEfGhIjKlMnOpQr"].join("_");
    const stripeTest = ["sk", "test", "51AbCdEfGhIjKlMnOpQr"].join("_");
    const urlCreds = ["https://alice", "s3cr3tPass@db.example.com/app"].join(
      ":",
    );
    const benignUrl = "https://example.com:8443/path/@handle";
    const diffInput = [
      `+const j = "${jwt}";`,
      `+const g = "${glpat}";`,
      `+const n = "${npmTok}";`,
      `+const s1 = "${stripeLive}";`,
      `+const s2 = "${stripeTest}";`,
      `+const u = "${urlCreds}";`,
      `+const ok = "${benignUrl}";`,
    ].join("\n");
    const scrubbed = scrubDiffSecrets(diffInput);
    for (const secret of [
      jwt,
      glpat,
      npmTok,
      stripeLive,
      stripeTest,
      "s3cr3tPass",
    ]) {
      assert.equal(
        scrubbed.includes(secret),
        false,
        `expected secret to be scrubbed`,
      );
    }
    assert.ok(
      scrubbed.includes("https://[REDACTED_CREDENTIALS]@db.example.com/app"),
    );
    assert.ok(scrubbed.includes(benignUrl));
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("companion server exposes authenticated bypass permissions endpoints and syncs capability state", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "teyrin-companion-bypass-"));
  let bypassEnabled = false;
  const desktopNotifications: boolean[] = [];
  const confirmations: {
    readonly reject: (error: Error) => void;
    readonly resolve: () => void;
  }[] = [];

  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "companion-devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
  });
  const pairing = auth.issuePairingSession(
    "https://teyrin.example.test",
    "teyrin-host",
  );
  const { deviceId, accessToken } = await auth.exchangePairingCode({
    pairingCode: pairing.payload.pairingCode,
    deviceName: "Pixel Phone",
    platform: "android",
    appVersion: "1.0.0",
  });

  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () =>
      ({
        getActiveProjectId: () => undefined,
        getBypassPermissions: () => ({ enabled: bypassEnabled }),
        setBypassPermissions: (enabled: boolean) => {
          bypassEnabled = enabled;
          return { enabled: bypassEnabled };
        },
        getConversationSummaries: () => [],
        getConversations: () => [],
        getProviderState: async () => ({ profiles: [] }),
        listLocalClis: async () => [],
        codeState: () => ({ workspaces: [] }),
        getSchedules: () => [],
        listGoalRuns: async () => [],
      }) as unknown as FounderDesktopRuntime,
    getScheduledTaskRuntime: () => ({ list: () => [] }),
    getWorkspaceRuntime: () => ({
      activeProjectId: () => undefined,
      projectCatalogue: () => ({
        revision: 1,
        selectedProjectId: "workspace_root",
        projects: [],
      }),
    }),
    confirmBypassPermissions: () =>
      new Promise<void>((resolve, reject) => {
        confirmations.push({ reject, resolve });
      }),
    onBypassPermissionsChanged: (enabled: boolean) => {
      desktopNotifications.push(enabled);
    },
    startChat: async () => ({ runId: "run_1", conversationId: "conv_1" }),
    cancelChat: () => true,
  } as unknown as Parameters<typeof createCompanionRuntimeBridge>[0]);

  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    pingIntervalMs: 0,
  });

  try {
    const port = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    };

    const unauthRes = await fetch(
      `${baseUrl}/api/v1/safety/bypass-permissions`,
    );
    assert.equal(unauthRes.status, 401);

    const bootstrapInitialRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers,
    });
    assert.equal(bootstrapInitialRes.status, 200);
    const bootstrapInitial = (await bootstrapInitialRes.json()) as {
      capabilities?: { bypassPermissionsV1?: boolean };
      bypassPermissions?: boolean;
    };
    assert.equal(bootstrapInitial.capabilities?.bypassPermissionsV1, true);
    assert.equal(bootstrapInitial.bypassPermissions, false);

    const initialGet = (await (
      await fetch(`${baseUrl}/api/v1/safety/bypass-permissions`, { headers })
    ).json()) as { enabled: boolean };
    assert.equal(initialGet.enabled, false);

    const badPost = await fetch(`${baseUrl}/api/v1/safety/bypass-permissions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: "yes" }),
    });
    assert.equal(badPost.status, 400);

    const askToEnable = () =>
      fetch(`${baseUrl}/api/v1/safety/bypass-permissions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: true }),
      });

    // The phone can only ask: Bypass stays off until the owner says yes on
    // the computer, and saying no leaves it off.
    const enablePost = await askToEnable();
    assert.equal(enablePost.status, 202);
    assert.deepEqual(await enablePost.json(), {
      enabled: false,
      pendingDesktopConfirmation: true,
    });
    assert.equal(bypassEnabled, false);
    assert.deepEqual(desktopNotifications, []);
    // Asking again while the question is open does not stack a second one.
    await askToEnable();
    assert.equal(confirmations.length, 1);
    confirmations[0]!.reject(new Error("Confirmation was cancelled."));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bypassEnabled, false);

    await askToEnable();
    assert.equal(confirmations.length, 2);
    confirmations[1]!.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bypassEnabled, true);
    assert.deepEqual(desktopNotifications, [true]);

    const afterGet = (await (
      await fetch(`${baseUrl}/api/v1/safety/bypass-permissions`, { headers })
    ).json()) as { enabled: boolean };
    assert.equal(afterGet.enabled, true);

    const bootstrapAfter = (await (
      await fetch(`${baseUrl}/api/v1/bootstrap`, { headers })
    ).json()) as { bypassPermissions?: boolean };
    assert.equal(bootstrapAfter.bypassPermissions, true);

    const disablePost = await fetch(
      `${baseUrl}/api/v1/safety/bypass-permissions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ enabled: false }),
      },
    );
    assert.equal(disablePost.status, 200);
    assert.deepEqual(await disablePost.json(), { enabled: false });
    assert.equal(bypassEnabled, false);
    assert.deepEqual(desktopNotifications, [true, false]);
    assert.ok(deviceId);
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("A4 assertFounderChatInput validation & incognito binary image ephemeralAttachments + budgetUsd forwarding", async () => {
  // 1. Validate budgetUsd, engineId, and incognito-only ephemeralAttachments fail-closed.
  const pngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const sampleAttachment = {
    ephemeralAttachmentId: "einc_test_img_1",
    fileName: "pixel-shot.png",
    mediaType: "image/png",
    sizeBytes: 68,
    base64Data: pngBase64,
  };
  const valid = assertFounderChatInput({
    budgetUsd: 5,
    engineId: "opencode",
    ephemeralAttachments: [sampleAttachment],
    privacyMode: "incognito",
    prompt: "Describe this screenshot",
  });
  assert.equal(valid.budgetUsd, 5);
  assert.equal(valid.engineId, "opencode");
  assert.equal(valid.ephemeralAttachments?.length, 1);
  assert.equal(valid.ephemeralAttachments?.[0]?.base64Data, pngBase64);

  assert.throws(
    () =>
      assertFounderChatInput({
        ephemeralAttachments: [sampleAttachment],
        privacyMode: "standard",
        prompt: "Must fail in standard mode",
      }),
    /incognito/iu,
  );
  assert.equal(
    assertFounderChatInput({ pace: "quick", prompt: "Hello" }).pace,
    "quick",
  );
  assert.equal(
    "pace" in assertFounderChatInput({ prompt: "No pace chosen" }),
    false,
  );
  assert.throws(
    () => assertFounderChatInput({ pace: "reckless", prompt: "Bad pace" }),
    /pace/iu,
  );
  assert.throws(
    () => assertFounderChatInput({ budgetUsd: 0, prompt: "Zero budget" }),
    /budget/iu,
  );
  assert.throws(
    () => assertFounderChatInput({ budgetUsd: 501, prompt: "Over cap" }),
    /budget/iu,
  );
  assert.throws(
    () =>
      assertFounderChatInput({
        engineId: "untrusted-cli",
        prompt: "Bad engine",
      }),
    /engine/iu,
  );

  // 2. End-to-end incognito streamChat forwards binary PNG as vision image without disk persistence.
  const dir = mkdtempSync(join(tmpdir(), "teyrin-comp-a4-"));
  const scope = {
    tenantId: "tenant_comp_a4",
    userId: "user_comp_a4",
    workspaceId: "workspace_comp_a4",
  } as const;
  const session: AuthenticatedControlPlaneSessionV2 = {
    authenticatedAt: "2026-12-20T12:00:00.000Z",
    capabilities: ["chat.stream", "provider.configure"],
    contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
    deviceId: "device_comp_a4",
    expiresAt: "2099-12-20T12:00:00.000Z",
    processInstanceId: "process_comp_a4",
    scope,
    sessionId: "session_comp_a4",
    transport: "electron-ipc",
  };
  const testEncryption: FounderRuntimeEncryption = {
    decryptString: (buffer) => buffer.toString("utf8"),
    encryptString: (plainText) => Buffer.from(plainText, "utf8"),
    isEncryptionAvailable: () => true,
  };
  const providerCalls: Array<{ readonly bodyText: string }> = [];
  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    createMemoryPrincipalState(),
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const bodyText = String(init?.body ?? "{}");
            providerCalls.push({ bodyText });
            const parsed = JSON.parse(bodyText) as { readonly model?: string };
            return sseTextResponse(
              parsed.model ?? "gpt-6-luna",
              "I see a tiny 1x1 red pixel.",
            );
          },
          policy,
        }),
      encryption: testEncryption,
    },
  );
  try {
    await runtime.configureProvider(
      "openai",
      "sk-openai-test-key-12345678901234567890",
    );
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const chatInput = {
      budgetUsd: 5,
      modelId: "gpt-6-luna",
      privacyMode: "incognito" as const,
      prompt: "What is in this screenshot?",
      routeId: "openai" as const,
    };
    const execution = runtime.prepareChatExecution(chatInput);
    const events: string[] = [];
    for await (const event of runtime.streamChat(
      {
        ...chatInput,
        conversationId: execution.conversationId,
        ephemeralAttachments: [sampleAttachment],
      },
      undefined,
      { execution },
    )) {
      events.push(event.type);
    }
    assert.ok(events.includes("chat.completed"));
    assert.equal(providerCalls.length, 1);
    assert.ok(
      providerCalls[0]?.bodyText.includes(`data:image/png;base64,${pngBase64}`),
      "expected binary PNG data URL to reach vision model in incognito",
    );
    assert.equal(
      runtime.getConversationSummaries(false).length,
      0,
      "incognito chat must not persist to recent conversations",
    );
  } finally {
    await runtime.close();
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("W1-1 companion token rotation grants 60s in-memory grace window and revocation clears it immediately", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-comp-grace-"));
  let nowMs = Date.UTC(2026, 11, 20, 9, 0, 0);
  try {
    const auth = await CompanionAuthStoreV1.create({
      vaultPath: join(tempDir, "devices.enc"),
      encrypt: (buf) => buf,
      decrypt: (buf) => buf,
      now: () => new Date(nowMs),
    });
    const session = auth.issuePairingSession(
      "https://teyrin.example.ts.net",
      "host",
    );
    const paired = await auth.exchangePairingCode({
      appVersion: "1.2.0",
      deviceName: "Pixel 9",
      pairingCode: session.payload.pairingCode,
      platform: "android",
    });
    const rotated = await auth.rotateDeviceToken(
      paired.deviceId,
      new Date(nowMs + 30 * 86_400_000).toISOString(),
    );
    assert.ok(auth.authenticateBearer(`Bearer ${rotated.accessToken}`));
    // Old token still authenticates within 60s grace window.
    nowMs += 30_000;
    assert.ok(auth.authenticateBearer(`Bearer ${paired.accessToken}`));
    // Old token expires strictly after 60s grace window.
    nowMs += 31_000;
    assert.equal(auth.authenticateBearer(`Bearer ${paired.accessToken}`), null);
    // Rotate again and revoke: grace must clear instantly.
    const rotated2 = await auth.rotateDeviceToken(
      paired.deviceId,
      new Date(nowMs + 30 * 86_400_000).toISOString(),
    );
    assert.ok(auth.authenticateBearer(`Bearer ${rotated.accessToken}`));
    await auth.revokeDevice(paired.deviceId);
    assert.equal(
      auth.authenticateBearer(`Bearer ${rotated.accessToken}`),
      null,
    );
    assert.equal(
      auth.authenticateBearer(`Bearer ${rotated2.accessToken}`),
      null,
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
});

test("0.10.15 Finding 1: companion listConversations with 30 long chats never freezes during active chat runs and coalesces bursts", async () => {
  const { createCompanionRuntimeBridge } =
    await import("../src/main/companion-bridge.js");
  let activeChat = true;
  let summaryReads = 0;
  let fullChatReads = 0;
  const summaries = Array.from({ length: 30 }, (_, idx) => ({
    id: `conv_perf_${idx + 1}`,
    messages: [],
    pinned: false,
    projectId: null,
    runs: [],
    title: `Long chat ${idx + 1}`,
    updatedAt: `2026-12-26T22:${String(idx).padStart(2, "0")}:00.000Z`,
  }));
  const fakeRuntime = {
    getActiveProjectId: () => undefined,
    getConversation: async (id: string) => {
      fullChatReads += 1;
      // Simulate heavy decryption/verification of a long chat (40ms each -> 1,200ms for 30).
      await new Promise((r) => setTimeout(r, 40));
      return {
        id,
        messages: [
          {
            content: `Enriched preview for ${id}`,
            createdAt: "2026-12-26T22:00:00.000Z",
            id: `m_${id}`,
            role: "assistant" as const,
          },
        ],
        pinned: false,
        projectId: null,
        runs: [],
        title: `Title ${id}`,
        updatedAt: "2026-12-26T22:00:00.000Z",
      };
    },
    getConversationSummaries: () => {
      summaryReads += 1;
      return summaries;
    },
  };

  const bridge = createCompanionRuntimeBridge({
    approvalBroker: {} as never,
    cancelChat: () => false,
    getFounderRuntime: () => fakeRuntime as never,
    getScheduledTaskRuntime: () => ({}) as never,
    getWorkspaceRuntime: () => ({}) as never,
    hasActiveChatRuns: () => activeChat,
    startChat: async () => {
      throw new Error("unused");
    },
  });

  const startedAt = performance.now();
  const [a, b, c, d] = await Promise.all([
    bridge.listConversations(),
    bridge.listConversations(),
    bridge.listConversations(),
    bridge.listConversations(),
  ]);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(a.length, 30);
  assert.equal(b.length, 30);
  assert.equal(c.length, 30);
  assert.equal(d.length, 30);
  assert.ok(
    elapsedMs < 1_000,
    `listConversations must not block on 30*40ms=1200ms full decrypts (took ${Math.round(elapsedMs)}ms)`,
  );
  assert.equal(
    summaryReads,
    1,
    "Concurrent burst requests must coalesce into a single list build",
  );
  assert.equal(
    fullChatReads,
    0,
    "Active chat runs must never synchronously open full conversation histories",
  );

  // Stop background timer cleanly once test completes.
  activeChat = false;
  for (let i = 0; i < 20 && fullChatReads === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(
    fullChatReads >= 1,
    "Idle background enricher should quietly populate previews when no chat is running",
  );
  activeChat = true;
});

test("the phone can ask this computer to share its connections, and only with a valid request", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-companion-handoff-"));
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
    now: () => new Date(nowMs),
  });
  const asked: unknown[] = [];
  const server = await CompanionServerV1.create({
    auth,
    port: 0,
    now: () => new Date(nowMs),
    bridge: {
      getHostName: () => "Mac mini",
      listModels: async () => [],
      listConversations: async () => [],
      getConversation: async () => null,
      renameConversation: async () => undefined,
      setConversationPinned: async () => undefined,
      deleteConversation: async () => undefined,
      startChat: async () => ({ conversationId: "c1", runId: "r1" }),
      cancelChat: async () => true,
      uploadAttachment: async (req) => ({
        fileId: "f1",
        fileName: req.fileName,
      }),
      downloadArtifact: async () => null,
      listProjects: async () => ({ activeProjectId: "p1", projects: [] }),
      selectProject: async () => undefined,
      listPendingApprovals: () => [],
      decideApproval: async () => undefined,
      listBriefings: async () => [],
      runBriefingNow: async () => ({ started: true }),
      shareConnections: async (input) => {
        asked.push(input);
        if (input.connectionId === "refused") throw new Error("Cancelled.");
        return { connections: [], sharing: { state: "on" } };
      },
    },
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "Mac mini",
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 10",
        platform: "android",
        appVersion: "1.5.15",
      }),
    });
    const { accessToken } = (await pairRes.json()) as { accessToken: string };
    const ask = (body: unknown, token = accessToken) =>
      fetch(`${baseUrl}/api/v1/connections/sharing`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    const all = await ask({ enabled: true });
    assert.equal(all.status, 200);
    assert.deepEqual(await all.json(), {
      connections: [],
      sharing: { state: "on" },
    });
    assert.equal(
      (await ask({ connectionId: "github", enabled: false })).status,
      200,
    );
    // The name shown on this computer comes from pairing, not the request.
    assert.deepEqual(asked, [
      { deviceName: "Pixel 10", enabled: true },
      { connectionId: "github", deviceName: "Pixel 10", enabled: false },
    ]);

    assert.equal((await ask({ enabled: true }, "wrong")).status, 401);
    for (const body of [
      {},
      { enabled: "yes" },
      { connectionId: 7, enabled: true },
      { connectionId: "x".repeat(201), enabled: true },
    ]) {
      assert.equal((await ask(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(asked.length, 2, "bad requests never reach the owner");
    assert.notEqual(
      (await ask({ connectionId: "refused", enabled: true })).status,
      200,
    );
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("companion pairing with includeCloudHandoff grants single-use pre-authorized handoff and bootstrap exposes computerCloudStatus", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-companion-handoff-"));
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
    now: () => new Date(nowMs),
  });
  const preAuthCalls: boolean[] = [];
  const server = await CompanionServerV1.create({
    auth,
    port: 0,
    now: () => new Date(nowMs),
    bridge: {
      getHostName: () => "Mac mini",
      listModels: async () => [],
      listConversations: async () => [],
      getConversation: async () => null,
      renameConversation: async () => undefined,
      setConversationPinned: async () => undefined,
      deleteConversation: async () => undefined,
      startChat: async () => ({ conversationId: "c1", runId: "r1" }),
      cancelChat: async () => true,
      uploadAttachment: async (req) => ({
        fileId: "f1",
        fileName: req.fileName,
      }),
      downloadArtifact: async () => null,
      listProjects: async () => ({ activeProjectId: "p1", projects: [] }),
      selectProject: async () => undefined,
      listPendingApprovals: () => [],
      decideApproval: async () => undefined,
      listBriefings: async () => [],
      runBriefingNow: async () => ({ started: true }),
      getComputerCloudStatus: async () => ({
        hasPaidPlan: true,
        planId: "professional",
        planName: "Plus",
        syncEnabled: true,
      }),
      requestCloudSyncHandoff: async (_deviceName, options) => {
        preAuthCalls.push(options?.preAuthorized === true);
        return {
          planId: "professional",
          planName: "Plus",
          syncEnabled: true,
          syncProviderKeys: false,
        };
      },
    },
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "Mac mini",
      undefined,
      { includeCloudHandoff: true },
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel 10",
        platform: "android",
        appVersion: "1.5.15",
      }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as {
      accessToken: string;
      cloudHandoffReady?: boolean;
      deviceId: string;
    };
    assert.equal(paired.cloudHandoffReady, true);

    const bootRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(bootRes.status, 200);
    const bootBody = (await bootRes.json()) as {
      computerCloudStatus?: {
        hasPaidPlan: boolean;
        planId?: string;
        planName?: string;
        syncEnabled: boolean;
      };
    };
    assert.deepEqual(bootBody.computerCloudStatus, {
      hasPaidPlan: true,
      planId: "professional",
      planName: "Plus",
      syncEnabled: true,
    });

    // First handoff after pairing with checkbox ticked is pre-authorized once.
    const h1 = await fetch(`${baseUrl}/api/v1/cloud-sync/handoff`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(h1.status, 200);
    // Second handoff is NOT pre-authorized (single-use consumption).
    const h2 = await fetch(`${baseUrl}/api/v1/cloud-sync/handoff`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(h2.status, 200);
    assert.deepEqual(preAuthCalls, [true, false]);
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("createCompanionRuntimeBridge forwards getComputerCloudStatus and requestCloudSyncHandoff and strips rich-card previews", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-companion-bridge-fwd-"));
  const nowMs = Date.UTC(2026, 11, 30, 12, 30, 0);
  const auth = await CompanionAuthStoreV1.create({
    vaultPath: join(tempDir, "devices.enc"),
    encrypt: (buf) => buf,
    decrypt: (buf) => buf,
    now: () => new Date(nowMs),
  });
  let receivedPreAuth: boolean | undefined;
  const bridge = createCompanionRuntimeBridge({
    approvalBroker: new ApprovalBrokerV1(),
    getFounderRuntime: () =>
      ({
        codeState: () => ({ activeWorkspaceId: null, workspaces: [] }),
        getActiveProjectId: () => "workspace_root",
        getConversations: () => [],
        getProviderState: async () => ({ configured: false, profiles: [] }),
        getScheduleRunLogs: () => [],
        listLocalClis: async () => [],
        listSidebarConversations: () => [],
        projectCatalogue: () => ({ projects: [] }),
      }) as never,
    getScheduledTaskRuntime: () => ({ list: () => [] }) as never,
    getWorkspaceRuntime: () =>
      ({
        projectCatalogue: () => ({ projects: [], revision: 1 }),
      }) as never,
    startChat: async () => {
      throw new Error("unused");
    },
    cancelChat: () => false,
    getComputerCloudStatus: async () => ({
      hasPaidPlan: true,
      planId: "professional",
      planName: "Plus",
      syncEnabled: true,
    }),
    requestCloudSyncHandoff: async (_deviceName, options) => {
      receivedPreAuth = options?.preAuthorized;
      return {
        planId: "professional",
        planName: "Plus",
        syncEnabled: true,
        syncProviderKeys: false,
      };
    },
  });
  const server = await CompanionServerV1.create({
    auth,
    bridge,
    port: 0,
    now: () => new Date(nowMs),
  });
  const port = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "Mac mini",
      undefined,
      { includeCloudHandoff: true },
    );
    const pairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairing.payload.pairingCode,
        deviceName: "Pixel",
        platform: "android",
        appVersion: "1.5.15",
      }),
    });
    const paired = (await pairRes.json()) as { accessToken: string };
    const bootRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    const bootText = await bootRes.text();
    assert.equal(bootRes.status, 200, bootText);
    const boot = JSON.parse(bootText) as {
      computerCloudStatus?: { planName?: string; syncEnabled?: boolean };
    };
    assert.equal(boot.computerCloudStatus?.planName, "Plus");
    assert.equal(boot.computerCloudStatus?.syncEnabled, true);

    const handoffRes = await fetch(`${baseUrl}/api/v1/cloud-sync/handoff`, {
      method: "POST",
      headers: { Authorization: `Bearer ${paired.accessToken}` },
    });
    assert.equal(handoffRes.status, 200);
    assert.equal(receivedPreAuth, true);

    // Review Finding 3: copied pairing links MUST NEVER pre-authorise recovery key handoff.
    receivedPreAuth = undefined;
    const linkPairing = auth.issuePairingSession(
      "https://teyrin-host.example.ts.net",
      "Mac mini",
      undefined,
      { asLink: true, includeCloudHandoff: true },
    );
    const linkPairRes = await fetch(`${baseUrl}/api/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: linkPairing.payload.pairingCode,
        deviceName: "Second Phone",
        platform: "android",
        appVersion: "1.5.15",
      }),
    });
    const linkPaired = (await linkPairRes.json()) as {
      accessToken: string;
      cloudHandoffReady?: boolean;
    };
    assert.equal(linkPaired.cloudHandoffReady, undefined);
    const linkHandoffRes = await fetch(`${baseUrl}/api/v1/cloud-sync/handoff`, {
      method: "POST",
      headers: { Authorization: `Bearer ${linkPaired.accessToken}` },
    });
    assert.equal(linkHandoffRes.status, 200);
    assert.equal(receivedPreAuth, false);
  } finally {
    await server.stop();
    await rm(tempDir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }

  const weatherSummary = toCompanionConversationSummary({
    id: "c_weather",
    title: "Weather",
    updatedAt: "2026-12-30T12:00:00.000Z",
    pinned: false,
    runs: [],
    messages: [
      {
        id: "m1",
        role: "assistant",
        content:
          '```teyrin-weather\n{"location":"Northumberland, UK"}\n```\nCool and breezy today [[cite:web_1]].',
      },
    ],
  });
  assert.equal(weatherSummary.preview, "Cool and breezy today .");

  const cardOnlySummary = toCompanionConversationSummary({
    id: "c_weather_only",
    title: "Weather only",
    updatedAt: "2026-12-30T12:00:00.000Z",
    pinned: false,
    runs: [],
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: 'teyrin-weather {"location":"Northumberland, UK"}',
      },
    ],
  });
  assert.equal(cardOnlySummary.preview, "Weather forecast");
});
