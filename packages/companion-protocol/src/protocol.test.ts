import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  COMPANION_MEMORY_SYNC_CONTRACT_VERSION,
  COMPANION_PROTOCOL_VERSION,
  CompanionEventBusV1,
  CompanionWebSocketServer,
  encodePairingUri,
  encodeQrMatrix,
  parsePairingUri,
  renderQrSvg,
  validateApprovalDecisionRequest,
  validateAttachmentUploadRequest,
  validateChatCancelRequest,
  validateChatStartRequest,
  validateIncognitoAttachmentUploadRequest,
  validateIncognitoClearRequest,
  validateMemoryPendingRespondRequest,
  validateMemorySyncRequest,
  validateMemoryUndoRequest,
  validateMissionControlMergeRequest,
  validateMissionControlStepAction,
  validateOrchestrateSteerRequest,
  validatePairRequest,
  validateSelectCodeWorkspaceRequest,
  validateSyncMemoryItem,
} from "./index.js";

test("pairing URI roundtrips and rejects insecure or malformed inputs", () => {
  const code = "pair_" + "x".repeat(20);
  const uri = encodePairingUri({
    version: 1,
    serverUrl: "https://teyrin-host.example.ts.net/ignored/path",
    pairingCode: code,
    hostName: "teyrin-host",
    fingerprint: "sha256_abc12345",
    expiresAt: "2026-11-27T12:00:00.000Z",
  });
  assert.ok(uri.startsWith("teyrin-pair://v1?"));
  const parsed = parsePairingUri(uri);
  assert.equal(parsed.serverUrl, "https://teyrin-host.example.ts.net");
  assert.equal(parsed.pairingCode, code);
  assert.equal(parsed.hostName, "teyrin-host");
  assert.equal(parsed.fingerprint, "sha256_abc12345");
  assert.equal(parsed.expiresAt, "2026-11-27T12:00:00.000Z");

  assert.throws(
    () =>
      encodePairingUri({
        version: 1,
        serverUrl: "http://127.0.0.1:8080",
        pairingCode: code,
        hostName: "teyrin-host",
        fingerprint: "sha256_abc12345",
        expiresAt: "2026-11-27T12:00:00.000Z",
      }),
    /https:\/\//,
  );
  assert.throws(
    () => parsePairingUri("https://example.com/not-teyrin"),
    /Unsupported pairing URI/,
  );
});

test("request validators accept valid payloads and reject invalid fields", () => {
  assert.equal(COMPANION_PROTOCOL_VERSION, "2026-12-05.2");

  const pair = validatePairRequest({
    pairingCode: "pair_" + "a".repeat(16),
    deviceName: "Pixel 8 Pro",
    platform: "android",
    appVersion: "1.0.0",
  });
  assert.equal(pair.deviceName, "Pixel 8 Pro");

  const chat = validateChatStartRequest({
    conversationId: "conv_123",
    codeWorkspaceId: "ws_abcdef012345",
    prompt: "Summarise today's briefing",
    routeId: "auto",
  });
  assert.equal(chat.prompt, "Summarise today's briefing");
  assert.equal(chat.codeWorkspaceId, "ws_abcdef012345");
  assert.equal(
    validateChatStartRequest({ prompt: "No folder", codeWorkspaceId: null })
      .codeWorkspaceId,
    null,
  );
  assert.throws(
    () =>
      validateChatStartRequest({
        prompt: "Bad folder",
        codeWorkspaceId: "../escape",
      }),
    /codeWorkspaceId/u,
  );
  assert.deepEqual(
    validateSelectCodeWorkspaceRequest({ codeWorkspaceId: "ws_abcdef012345" }),
    { codeWorkspaceId: "ws_abcdef012345" },
  );
  assert.deepEqual(
    validateSelectCodeWorkspaceRequest({ codeWorkspaceId: null }),
    { codeWorkspaceId: null },
  );
  // Kotlinx Serialization with explicitNulls = false omits null fields as {}.
  assert.deepEqual(validateSelectCodeWorkspaceRequest({}), {
    codeWorkspaceId: null,
  });
  assert.throws(
    () => validateSelectCodeWorkspaceRequest({ codeWorkspaceId: "../bad" }),
    /codeWorkspaceId/u,
  );
  assert.throws(
    () =>
      validateSelectCodeWorkspaceRequest({ workspaceId: "ws_abcdef012345" }),
    /codeWorkspaceId/u,
  );
  for (const chatMode of [
    "ask",
    "auto",
    "plan",
    "build",
    "orchestrate",
  ] as const) {
    assert.equal(
      validateChatStartRequest({ prompt: "hello", chatMode }).chatMode,
      chatMode,
    );
  }
  assert.throws(
    () => validateChatStartRequest({ prompt: "hello", chatMode: "unsafe" }),
    /chatMode/u,
  );

  const incog = validateChatStartRequest({
    prompt: "Private question",
    privacyMode: "incognito",
    incognitoLocalOnly: true,
  });
  assert.equal(incog.privacyMode, "incognito");
  assert.equal(incog.incognitoLocalOnly, true);

  assert.throws(() =>
    validateChatStartRequest({
      prompt: "Vault attempt",
      privacyMode: "vault",
    }),
  );

  const incogClear = validateIncognitoClearRequest({
    conversationId: "incog_123",
  });
  assert.equal(incogClear.conversationId, "incog_123");

  const cancel = validateChatCancelRequest({ runId: "run_123" });
  assert.equal(cancel.runId, "run_123");

  const approval = validateApprovalDecisionRequest({
    approvalId: "apr_123",
    decision: "allow_once",
  });
  assert.equal(approval.decision, "allow_once");

  const attachment = validateAttachmentUploadRequest({
    fileName: "notes.pdf",
    mimeType: "application/pdf",
    dataBase64: "JVBERi0xLjQK",
  });
  assert.equal(attachment.fileName, "notes.pdf");

  assert.throws(() =>
    validateAttachmentUploadRequest({
      fileName: "../secret.txt",
      mimeType: "text/plain",
      dataBase64: "aGVsbG8=",
    }),
  );
  assert.throws(() =>
    validateApprovalDecisionRequest({
      approvalId: "apr_123",
      decision: "skip_all",
    }),
  );
});

test("CompanionEventBusV1 assigns monotonic sequences and detects replay gaps", () => {
  const bus = new CompanionEventBusV1({ maxBuffer: 3 });
  const received: number[] = [];
  const unsubscribe = bus.subscribe((event) => received.push(event.seq));

  bus.publish("chat.run_started", { runId: "r1" });
  bus.publish("chat.event", { delta: "a" });
  bus.publish("chat.event", { delta: "b" });
  bus.publish("chat.run_finished", { runId: "r1" });

  unsubscribe();
  bus.publish("briefing.completed", { runId: "b1" });

  assert.deepEqual(received, [1, 2, 3, 4]);
  assert.equal(bus.latestSeq, 5);

  const exact = bus.replaySince(3);
  assert.equal(exact.gap, false);
  assert.deepEqual(
    exact.events.map((event) => event.seq),
    [4, 5],
  );

  const evicted = bus.replaySince(1);
  assert.equal(evicted.gap, true);
  assert.deepEqual(
    evicted.events.map((event) => event.seq),
    [3, 4, 5],
  );
});

test("CompanionWebSocketServer enforces auth and handles small + multi-KB messages", async (t) => {
  const expectedBearer = "tok_" + "s".repeat(24);
  const server = createServer();
  const received: string[] = [];

  const wss = new CompanionWebSocketServer<{ deviceId: string }>({
    path: "/api/v1/ws",
    authenticate: (req) => {
      const auth = req.headers.authorization;
      return auth === `Bearer ${expectedBearer}`
        ? { deviceId: "dev_android_1" }
        : null;
    },
    onConnection: (conn) => {
      conn.sendJson({ type: "connected", deviceId: conn.context.deviceId });
    },
    onMessage: (conn, message) => {
      received.push(message);
      conn.sendJson({ echoLength: message.length });
    },
  });
  wss.attach(server);

  const listened = await new Promise<boolean>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") {
        resolve(false);
        return;
      }
      reject(error);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve(true);
    });
  });
  if (!listened) {
    server.close();
    t.skip("Offline kernel sandbox forbids loopback TCP listeners (EPERM).");
    return;
  }
  const port = (server.address() as AddressInfo).port;

  try {
    // Unauthorized upgrade is rejected cleanly.
    const rejected = await fetch(`http://127.0.0.1:${port}/api/v1/ws`, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    }).catch((error: unknown) => error);
    // Node fetch either rejects on non-101 or surfaces status 401.
    if (rejected instanceof Response) {
      assert.equal(rejected.status, 401);
    } else {
      assert.ok(rejected instanceof Error);
    }

    // Authorized connection works via Node 24 WebSocket + Authorization header.
    const wsCtor = WebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const client = new wsCtor(`ws://127.0.0.1:${port}/api/v1/ws`, {
      headers: { Authorization: `Bearer ${expectedBearer}` },
    });

    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      client.addEventListener("open", () => {
        client.send("hello");
        client.send("x".repeat(20_000));
      });
      client.addEventListener("message", (event) => {
        messages.push(String(event.data));
        if (messages.length === 3) resolve();
      });
      client.addEventListener("error", () =>
        reject(new Error("WebSocket error")),
      );
    });

    assert.equal(JSON.parse(messages[0]!).deviceId, "dev_android_1");
    assert.equal(JSON.parse(messages[1]!).echoLength, 5);
    assert.equal(JSON.parse(messages[2]!).echoLength, 20_000);
    assert.equal(received[0], "hello");
    assert.equal(received[1]?.length, 20_000);

    client.close();
  } finally {
    wss.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("QR encoder produces valid finder patterns and clean SVG output", () => {
  const sampleUri = encodePairingUri({
    version: 1,
    serverUrl: "https://teyrin-host.example.ts.net",
    pairingCode: "pair_" + "q".repeat(20),
    hostName: "teyrin-host",
    fingerprint: "sha256_deadbeef1234",
    expiresAt: "2026-11-27T12:00:00.000Z",
  });

  const matrix = encodeQrMatrix(sampleUri);
  assert.ok(matrix.version >= 6 && matrix.version <= 12);
  assert.equal(matrix.size, matrix.version * 4 + 17);

  // Verify 7x7 finder outer corners are dark at TL, TR, BL.
  assert.equal(matrix.modules[0]![0], true);
  assert.equal(matrix.modules[6]![6], true);
  assert.equal(matrix.modules[3]![3], true);
  assert.equal(matrix.modules[0]![matrix.size - 1], true);
  assert.equal(matrix.modules[matrix.size - 1]![0], true);
  // White separator adjacent to top-left finder
  assert.equal(matrix.modules[0]![7], false);
  assert.equal(matrix.modules[7]![0], false);

  const svg = renderQrSvg(sampleUri);
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith("</svg>"));
  assert.ok(!svg.includes("<script"));
  assert.equal(svg, renderQrSvg(sampleUri));
});

test("Mission Control & S01 ephemeral incognito validators enforce bounds and fail closed", () => {
  for (const action of ["pause", "resume", "cancel", "retry"] as const) {
    assert.equal(validateMissionControlStepAction(action), action);
  }
  assert.throws(
    () => validateMissionControlStepAction("delete"),
    /Mission Control step action/u,
  );

  const merge = validateMissionControlMergeRequest({
    expectedCommitSha: "a1b2c3d4e5f60718293a",
  });
  assert.equal(merge.expectedCommitSha, "a1b2c3d4e5f60718293a");
  assert.throws(
    () =>
      validateMissionControlMergeRequest({ expectedCommitSha: "not-a-sha!" }),
    /expectedCommitSha/u,
  );
  assert.throws(
    () => validateMissionControlMergeRequest({ expectedCommitSha: "abc" }),
    /expectedCommitSha/u,
  );

  // budgetUsd & engineId on chat start
  const orchChat = validateChatStartRequest({
    prompt: "Ship feature",
    chatMode: "orchestrate",
    budgetUsd: 12.5,
    engineId: "opencode",
  });
  assert.equal(orchChat.budgetUsd, 12.5);
  assert.equal(orchChat.engineId, "opencode");

  assert.throws(
    () => validateChatStartRequest({ prompt: "bad", budgetUsd: 0 }),
    /budgetUsd/u,
  );
  assert.throws(
    () => validateChatStartRequest({ prompt: "bad", budgetUsd: 9999 }),
    /budgetUsd/u,
  );
  assert.throws(
    () => validateChatStartRequest({ prompt: "bad", engineId: "evil-shell" }),
    /engineId/u,
  );

  // S01 ephemeral incognito attachments
  const incogUpload = validateIncognitoAttachmentUploadRequest({
    fileName: "receipt.png",
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    conversationId: "incog_session_1",
  });
  assert.equal(incogUpload.fileName, "receipt.png");
  assert.equal(incogUpload.mimeType, "image/png");
  assert.equal(incogUpload.conversationId, "incog_session_1");

  // Reject path traversal & invalid MIME
  assert.throws(
    () =>
      validateIncognitoAttachmentUploadRequest({
        fileName: "../secret.txt",
        mimeType: "text/plain",
        dataBase64: "YQ==",
      }),
    /fileName/u,
  );
  assert.throws(
    () =>
      validateIncognitoAttachmentUploadRequest({
        fileName: "note.txt",
        mimeType: "not a mime",
        dataBase64: "YQ==",
      }),
    /mimeType/u,
  );

  // ephemeralAttachmentIds allowed ONLY in incognito mode
  const incogChat = validateChatStartRequest({
    prompt: "Check this photo",
    privacyMode: "incognito",
    incognitoLocalOnly: true,
    ephemeralAttachmentIds: ["einc_abc123"],
  });
  assert.deepEqual(incogChat.ephemeralAttachmentIds, ["einc_abc123"]);

  assert.throws(
    () =>
      validateChatStartRequest({
        prompt: "Normal chat with ephemeral attachment",
        ephemeralAttachmentIds: ["einc_abc123"],
      }),
    /incognito mode/u,
  );
  assert.throws(
    () =>
      validateChatStartRequest({
        prompt: "Standard chat with ephemeral attachment",
        privacyMode: "standard",
        ephemeralAttachmentIds: ["einc_abc123"],
      }),
    /incognito mode/u,
  );

  // Orchestrate steer request validation
  assert.deepEqual(
    validateOrchestrateSteerRequest({
      workPackageId: "wp_123",
      note: "Focus on unit tests first",
    }),
    { workPackageId: "wp_123", note: "Focus on unit tests first" },
  );
  assert.throws(
    () =>
      validateOrchestrateSteerRequest({
        workPackageId: "../bad",
        note: "hello",
      }),
    /workPackageId/u,
  );
  assert.throws(
    () =>
      validateOrchestrateSteerRequest({
        workPackageId: "wp_123",
        note: "   ",
      }),
    /note/u,
  );
});

test("memory sync schemas, validators, and WS events round-trip and reject invalid payloads", () => {
  assert.equal(COMPANION_MEMORY_SYNC_CONTRACT_VERSION, "2026-08-30");
  const item = validateSyncMemoryItem({
    recordId: "mem_123",
    text: "We've got a dog called Biscuit.",
    category: "fact",
    scope: "user_private",
    projectId: "proj_home",
    projectName: "Home",
    pinned: true,
    updatedAt: "2026-12-30T10:00:00.000Z",
    expiresAt: "2027-01-10T23:59:59.000Z",
    sourceConversationId: "conv_1",
    sourceConversationTitle: "Pets chat",
    deleted: false,
    restoredFromUndo: false,
  });
  assert.equal(item.recordId, "mem_123");
  assert.equal(item.sourceConversationTitle, "Pets chat");

  const syncReq = validateMemorySyncRequest({ items: [item] });
  assert.equal(syncReq.items.length, 1);

  const tombstone = validateSyncMemoryItem({
    recordId: "mem_tombstone_1",
    text: "",
    category: "fact",
    scope: "user_private",
    updatedAt: "2026-12-30T10:05:00.000Z",
    deleted: true,
    deletedAt: "2026-12-30T10:05:00.000Z",
  });
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.text, "");

  assert.throws(
    () =>
      validateSyncMemoryItem({
        recordId: "mem_empty_active",
        text: "",
        category: "fact",
        scope: "user_private",
        updatedAt: "2026-12-30T10:05:00.000Z",
      }),
    /text/u,
  );

  assert.throws(
    () =>
      validateSyncMemoryItem({
        recordId: "mem_bad",
        text: "bad scope",
        category: "fact",
        scope: "organisation",
        updatedAt: "2026-12-30T10:00:00.000Z",
      }),
    /scope/u,
  );
  assert.throws(
    () =>
      validateSyncMemoryItem({
        recordId: "mem_bad",
        text: "bad category",
        category: "secret",
        scope: "user_private",
        updatedAt: "2026-12-30T10:00:00.000Z",
      }),
    /category/u,
  );

  const undoReq = validateMemoryUndoRequest({
    recordId: "mem_123",
    conversationId: "conv_1",
    messageHash: "abc123",
  });
  assert.equal(undoReq.recordId, "mem_123");
  assert.throws(
    () => validateMemoryUndoRequest({ recordId: "../escape" }),
    /recordId/u,
  );

  const pendingAccept = validateMemoryPendingRespondRequest({
    pendingId: "pend_1",
    decision: "accept",
  });
  assert.equal(pendingAccept.decision, "accept");
  assert.throws(
    () =>
      validateMemoryPendingRespondRequest({
        pendingId: "pend_1",
        decision: "maybe",
      }),
    /decision/u,
  );

  const bus = new CompanionEventBusV1({ maxBuffer: 10 });
  const syncedEvent = bus.publish("memory.synced", {
    type: "memory.synced",
    serverTime: "2026-12-30T10:00:00.000Z",
    changedIds: ["mem_123"],
  });
  const noticeEvent = bus.publish("memory.notice", {
    type: "memory.notice",
    conversationId: "conv_1",
    kind: "saved",
    recordId: "mem_123",
    text: "We've got a dog called Biscuit.",
    action: "added",
  });
  assert.equal(syncedEvent.type, "memory.synced");
  assert.equal(noticeEvent.type, "memory.notice");
});
