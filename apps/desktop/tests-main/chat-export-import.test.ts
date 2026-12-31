import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { strToU8, zipSync } from "fflate";
import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";

import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import {
  readChatExportV1,
  type ChatExportFileV1,
} from "../src/renderer/utils/chat-export-file.js";

const SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-06T06:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_import",
  expiresAt: "2099-12-06T06:00:00.000Z",
  processInstanceId: "process_import",
  scope: {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  },
  sessionId: "session_import",
  transport: "electron-ipc",
};

function chat(id: number, words = "Hello there"): Record<string, unknown> {
  const time = 1_600_000_000 + id * 86_400;
  return {
    conversation_id: `chat-${id}`,
    create_time: time,
    current_node: "b",
    mapping: {
      a: {
        children: ["b"],
        id: "a",
        message: {
          author: { role: "user" },
          content: { content_type: "text", parts: [words] },
          create_time: time,
        },
        parent: null,
      },
      b: {
        children: [],
        id: "b",
        message: {
          author: { role: "assistant" },
          content: { content_type: "text", parts: ["Hi"] },
          create_time: time + 5,
        },
        parent: "a",
      },
    },
    title: `Chat ${id}`,
    update_time: time + 5,
  };
}

function file(name: string, bytes: Uint8Array): ChatExportFileV1 {
  const blob = new Blob([new Uint8Array(bytes)]);
  return {
    name,
    size: blob.size,
    stream: () => blob.stream() as ReadableStream<Uint8Array>,
  };
}

const json = (value: unknown) => strToU8(JSON.stringify(value));

test("an export zip is read as it arrives, and only its chats are unpacked", async () => {
  const zip = zipSync({
    "conversations-000.json": json([chat(1)]),
    "conversations-001.json": json([chat(2)]),
    "photos/cat.png": new Uint8Array(200_000).fill(7),
    "shared_conversations.json": json([{ id: "not a chat" }]),
    "user.json": json({ email: "someone@example.test" }),
  });
  const read = await readChatExportV1([file("export.zip", zip)]);
  assert.equal(read.leftOut, 0);
  assert.deepEqual(
    (JSON.parse(read.rawJson) as { title: string }[]).map((c) => c.title),
    ["Chat 2", "Chat 1"],
  );

  const plain = await readChatExportV1([
    file("conversations.json", json([chat(1)])),
  ]);
  assert.equal((JSON.parse(plain.rawJson) as unknown[]).length, 1);
});

test("a zip with no chats, or a cut-off one, says so", async () => {
  await assert.rejects(
    readChatExportV1([file("a.zip", zipSync({ "user.json": json({}) }))]),
    /no chats in this zip/u,
  );
  const whole = zipSync({
    "conversations.json": json([chat(1, "word ".repeat(9_000))]),
  });
  await assert.rejects(
    readChatExportV1([file("a.zip", whole.subarray(0, 120))]),
    /damaged/u,
  );
});

test("an export too big to bring in at once keeps the newest chats and counts the rest", async () => {
  const words = "a".repeat(12 * 1024 * 1024);
  const read = await readChatExportV1([
    file(
      "conversations.json",
      json([1, 2, 3, 4, 5].map((n) => chat(n, words))),
    ),
  ]);
  assert.equal(read.leftOut, 2);
  assert.deepEqual(
    (JSON.parse(read.rawJson) as { title: string }[]).map((c) => c.title),
    ["Chat 5", "Chat 4", "Chat 3"],
  );
});

test("every imported chat keeps its name and date, and a second import adds only what is new", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-import-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: {
        decryptString: (buffer) => buffer.toString("utf8"),
        encryptString: (text) => Buffer.from(text, "utf8"),
        isEncryptionAvailable: () => true,
      },
    },
  );
  try {
    const first = Array.from({ length: 700 }, (_, n) => chat(n));
    const rawJson = JSON.stringify(first);
    assert.equal(
      runtime.previewChatHistory({ rawJson }).conversationCount,
      700,
    );
    const done = runtime.commitChatHistory({ extractMemories: false, rawJson });
    assert.equal(done.conversationsImported, 700);
    assert.equal(done.messagesImported, 1_400);

    const again = runtime.commitChatHistory({
      extractMemories: false,
      rawJson: JSON.stringify([...first, chat(700)]),
    });
    assert.equal(again.conversationsImported, 1);
    assert.equal(again.skipped, 700);

    const listed = runtime.getConversationSummaries(true);
    assert.equal(listed.length, 701);
    assert.equal(listed[0]?.title, "Chat 700");
    assert.equal(
      listed[0]?.updatedAt,
      new Date((1_600_000_000 + 700 * 86_400 + 5) * 1000).toISOString(),
    );
  } finally {
    await runtime.dispose();
    rmSync(dir, { force: true, maxRetries: 5, recursive: true });
  }
});
