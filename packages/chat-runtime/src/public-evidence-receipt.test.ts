import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  ConversationProjectionMessage,
  PublicEvidenceReceiptSourceV1,
} from "@teyrin/contracts";
import { LocalStateStore } from "@teyrin/local-state";

import {
  PublicEvidenceReceiptStoreV1,
  assertPublicEvidenceReceiptChainV1,
} from "./public-evidence-receipt.js";

const scope = {
  tenantId: "tenant_1",
  userId: "user_1",
  workspaceId: "workspace_1",
};
const source: PublicEvidenceReceiptSourceV1 = {
  citationClass: "search",
  locator: {
    checksum: "a".repeat(64),
    displayLocator: "https://example.com/report",
    kind: "public_web",
    sourceId: "web_source_1",
    versionId: "web_version_1",
  },
  permissionStatus: "active",
  title: "Example report",
};
const sourcePointers = [
  {
    checksum: source.locator.checksum,
    locator: source.locator.displayLocator,
    sourceId: source.locator.sourceId,
    versionId: source.locator.versionId,
  },
];
const userMessage: ConversationProjectionMessage = {
  eventHash: "b".repeat(64),
  eventId: "conversation_event_user",
  message: {
    content: "Compare this repository with public alternatives.",
    role: "user",
    sensitivity: "internal",
    sourcePointers: [],
    sourceTrust: "user",
  },
  occurredAt: "2026-09-13T10:00:00.000Z",
  sequence: 1,
};
const assistantMessage: ConversationProjectionMessage = {
  eventHash: "c".repeat(64),
  eventId: "conversation_event_assistant",
  message: {
    content: "The comparison is complete.",
    role: "assistant",
    sensitivity: "internal",
    sourcePointers,
    sourceTrust: "external",
  },
  occurredAt: "2026-09-13T10:00:01.000Z",
  sequence: 2,
};

test("records, verifies and fail-closes a parent-bound public evidence receipt", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-receipt-"));
  const localState = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  const store = new PublicEvidenceReceiptStoreV1(localState);
  const record = {
    assistantMessage,
    conversationId: "conversation_1",
    finalClassification: "internal" as const,
    occurredAt: "2026-09-13T10:00:02.000Z",
    parentChatAttemptId: "attempt_1",
    parentChatRunId: "run_1",
    parentInputClassification: "internal" as const,
    scope,
    sources: [source],
    taskId: "task_1",
    userMessage,
  };

  localState.transaction((transaction) => {
    const events = store.recordInTransaction(transaction, record);
    assert.equal(events.length, 3);
    assertPublicEvidenceReceiptChainV1(events);
  });

  const verified = store.verifiedSourcesForParent({
    activeMessages: [userMessage, assistantMessage],
    conversationId: "conversation_1",
    parentAttemptId: "attempt_1",
    parentAttemptStatus: "completed",
    parentInputClassification: "internal",
    parentRunId: "run_1",
    parentRunStatus: "completed",
    parentSourceLocators: [source.locator],
    scope,
    taskId: "task_1",
    userEventDigest: userMessage.eventHash,
    userEventId: userMessage.eventId,
  });
  assert.deepEqual(verified, [source]);

  assert.deepEqual(
    store.verifiedSourcesForParent({
      activeMessages: [
        userMessage,
        { ...assistantMessage, eventHash: "d".repeat(64) },
      ],
      conversationId: "conversation_1",
      parentAttemptId: "attempt_1",
      parentAttemptStatus: "completed",
      parentInputClassification: "internal",
      parentRunId: "run_1",
      parentRunStatus: "completed",
      parentSourceLocators: [source.locator],
      scope,
      taskId: "task_1",
      userEventDigest: userMessage.eventHash,
      userEventId: userMessage.eventId,
    }),
    [],
  );
  assert.deepEqual(
    store.verifiedSourcesForParent({
      activeMessages: [userMessage, assistantMessage],
      conversationId: "conversation_1",
      parentAttemptId: "attempt_wrong",
      parentAttemptStatus: "completed",
      parentInputClassification: "internal",
      parentRunId: "run_1",
      parentRunStatus: "completed",
      parentSourceLocators: [source.locator],
      scope,
      taskId: "task_1",
      userEventDigest: userMessage.eventHash,
      userEventId: userMessage.eventId,
    }),
    [],
  );
  assert.throws(
    () =>
      localState.transaction((transaction) =>
        store.recordInTransaction(transaction, {
          ...record,
          sources: [{ ...source, title: "Changed title" }],
        }),
      ),
    /conflicts/,
  );
  assert.throws(
    () =>
      assertPublicEvidenceReceiptChainV1(
        store.eventsForConversation(scope, "conversation_1")[0]!.slice(0, 2),
      ),
    /exactly three/,
  );

  localState.close();
  rmSync(directory, { force: true, recursive: true });
});

test("rolls back the complete receipt when the parent transaction fails", () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-evidence-rollback-"));
  const localState = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "test-key" }),
    },
    profileId: "founder-alpha",
  });
  const store = new PublicEvidenceReceiptStoreV1(localState);
  assert.throws(() =>
    localState.transaction((transaction) => {
      store.recordInTransaction(transaction, {
        assistantMessage,
        conversationId: "conversation_rollback",
        finalClassification: "internal",
        occurredAt: "2026-09-13T10:00:02.000Z",
        parentChatAttemptId: "attempt_rollback",
        parentChatRunId: "run_rollback",
        parentInputClassification: "internal",
        scope,
        sources: [source],
        taskId: "task_rollback",
        userMessage,
      });
      throw new Error("parent write failed");
    }),
  );
  assert.deepEqual(
    store.eventsForConversation(scope, "conversation_rollback"),
    [],
  );
  localState.close();
  rmSync(directory, { force: true, recursive: true });
});
