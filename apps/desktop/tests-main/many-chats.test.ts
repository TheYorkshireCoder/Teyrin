import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";

import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-23T08:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_many_chats",
  expiresAt: "2099-12-23T08:00:00.000Z",
  processInstanceId: "process_many_chats",
  scope: {
    tenantId: "tenant_many_chats",
    userId: "user_many_chats",
    workspaceId: "workspace_many_chats",
  },
  sessionId: "session_many_chats",
  transport: "electron-ipc",
};

test("a chat stays in reach however many newer ones there are", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-many-chats-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [],
        encryption: {
          decryptString: (buffer) => buffer.toString("utf8"),
          encryptString: (plainText) => Buffer.from(plainText, "utf8"),
          isEncryptionAvailable: () => true,
        },
      },
    );
    const oldest = "conversation_oldest";
    const execution = runtime.prepareChatExecution({
      conversationId: oldest,
      prompt: "The very first chat",
      routeId: "auto" as const,
    });
    runtime.settleChatExecution(execution, "failed", "chat_start_failed");
    for (let index = 0; index < 120; index += 1)
      runtime.reserveAttachmentConversation();

    assert.equal(runtime.getConversationSummaries(true).length, 121);
    assert.equal(runtime.getConversationSummaries().length, 121);
    const opened = await runtime.getConversation(oldest);
    assert.equal(opened.messages[0]?.content, "The very first chat");
    const branch = runtime.branchConversation({
      conversationId: oldest,
      upToMessageId: opened.messages[0]!.id,
    });
    assert.notEqual(branch.conversationId, oldest);

    // Work Studio lists the files made in a project's chats.
    const work = await runtime.workStudioLoad({ projectId: "general" });
    assert.equal(work.projectId, "general");
    runtime.close();
  } finally {
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});
