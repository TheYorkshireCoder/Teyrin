import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalStateStore,
  type LocalStateProfileKeyProvider,
} from "@teyrin/local-state";
import type {
  TaskEventAppendInputV2,
  TaskEventPayloadV2,
  TaskEventTypeV2,
} from "@teyrin/contracts";
import {
  FileTaskEventStore,
  TaskEventIdempotencyConflictError,
  TaskEventIntegrityError,
  TransactionalTaskEventStoreV2,
  verifyTaskEventSequence,
  TASK_EVENT_CONTRACT_VERSION,
  type TaskEvent,
  type TaskEventInput,
} from "./index.js";

function sequenceEvent(
  taskId: string,
  sequence: number,
  payload: TaskEventInput,
  idempotencyKey: string = `key-${sequence}`,
): TaskEvent {
  return {
    ...payload,
    contractVersion: TASK_EVENT_CONTRACT_VERSION,
    id: `event-${sequence}`,
    idempotencyKey,
    occurredAt: `2026-01-01T00:00:0${sequence}Z`,
    sequence,
    taskId,
  };
}

const scope = {
  tenantId: "tenant-1",
  userId: "user-1",
  workspaceId: "workspace-1",
};

test("verifies append-only task event sequences", () => {
  assert.deepStrictEqual(verifyTaskEventSequence([]), { valid: true });

  const valid: readonly TaskEvent[] = [
    sequenceEvent("task-1", 1, { goal: "g", type: "task.created" }),
    sequenceEvent("task-1", 2, {
      steps: ["a"],
      type: "plan.proposed",
    }),
    sequenceEvent("task-1", 3, {
      reason: "done",
      type: "task.completed",
    }),
  ];
  assert.deepStrictEqual(verifyTaskEventSequence(valid), { valid: true });

  const mismatched: readonly TaskEvent[] = [
    sequenceEvent("task-1", 1, { goal: "g", type: "task.created" }),
    sequenceEvent("task-2", 2, { steps: [], type: "plan.proposed" }),
  ];
  assert.deepStrictEqual(verifyTaskEventSequence(mismatched), {
    valid: false,
    reason: "mismatched taskId",
  });

  const nonContiguous: readonly TaskEvent[] = [
    sequenceEvent("task-1", 1, { goal: "g", type: "task.created" }),
    sequenceEvent("task-1", 3, { steps: [], type: "plan.proposed" }),
  ];
  assert.deepStrictEqual(verifyTaskEventSequence(nonContiguous), {
    valid: false,
    reason: "non-contiguous sequence",
  });

  const duplicateKey: readonly TaskEvent[] = [
    sequenceEvent("task-1", 1, { goal: "g", type: "task.created" }, "same"),
    sequenceEvent("task-1", 2, { steps: [], type: "plan.proposed" }, "same"),
  ];
  assert.deepStrictEqual(verifyTaskEventSequence(duplicateKey), {
    valid: false,
    reason: "duplicate idempotencyKey",
  });

  const afterTerminal: readonly TaskEvent[] = [
    sequenceEvent("task-1", 1, { goal: "g", type: "task.created" }),
    sequenceEvent("task-1", 2, { reason: "no", type: "task.failed" }),
    sequenceEvent("task-1", 3, { steps: [], type: "plan.proposed" }),
  ];
  assert.deepStrictEqual(verifyTaskEventSequence(afterTerminal), {
    valid: false,
    reason: "event after terminal state",
  });
});

test("replays an append-only task after restart without repeating an idempotent completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-task-"));
  const first = new FileTaskEventStore(directory);
  await first.append(
    scope,
    "task-1",
    { goal: "Create a safe brief", type: "task.created" },
    "create",
  );
  await first.append(
    scope,
    "task-1",
    { tool: "source.search", toolCallId: "call-1", type: "tool.started" },
    "start",
  );
  const completed = await first.append(
    scope,
    "task-1",
    {
      summary: "Found three sources",
      toolCallId: "call-1",
      type: "tool.completed",
    },
    "complete",
  );
  const restarted = new FileTaskEventStore(directory);
  const duplicate = await restarted.append(
    scope,
    "task-1",
    {
      summary: "Found three sources",
      toolCallId: "call-1",
      type: "tool.completed",
    },
    "complete",
  );
  await restarted.append(scope, "task-1", { type: "task.completed" }, "finish");
  const projection = await restarted.replay(scope, "task-1");
  assert.equal(duplicate.id, completed.id);
  assert.equal(projection.status, "completed");
  assert.equal(projection.events.length, 4);
  assert.equal(projection.timeline[0]?.label, "Understanding the request");
});

test("rejects invalid task lifecycle transitions", async () => {
  const store = new FileTaskEventStore(
    await mkdtemp(join(tmpdir(), "teyrin-task-")),
  );
  await assert.rejects(() =>
    store.append(
      scope,
      "task-2",
      { summary: "No start", toolCallId: "call-2", type: "tool.completed" },
      "bad",
    ),
  );
});

const profileKey: LocalStateProfileKeyProvider = {
  getProfileKey: () => ({
    key: new Uint8Array(32).fill(3),
    keyId: "test-key-1",
  }),
};

function session(overrides: Partial<typeof scope> = {}) {
  return {
    authenticatedAt: "2026-08-12T00:00:00.000Z",
    capabilities: ["chat.stream"] as const,
    contractVersion: "2026-08-13.1" as const,
    deviceId: "device-1",
    expiresAt: "2099-08-12T00:00:00.000Z",
    processInstanceId: "process-1",
    sessionId: "session-1",
    scope: { ...scope, ...overrides },
    transport: "electron-ipc" as const,
  };
}

function taskInput(
  taskId: string,
  type: TaskEventTypeV2,
  idempotencyKey: string,
  payload: TaskEventPayloadV2,
): TaskEventAppendInputV2 {
  return {
    contractVersion: "2026-08-12" as const,
    idempotencyKey,
    occurredAt: "2026-08-12T00:00:00.000Z",
    payload,
    taskId,
    type,
  };
}

async function v2Store() {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-task-v2-"));
  const state = new LocalStateStore({
    databasePath: join(directory, "profile.sqlite"),
    keyProvider: profileKey,
    profileId: "profile-1",
  });
  return { directory, state, tasks: new TransactionalTaskEventStoreV2(state) };
}

test("v2 binds immutable authenticated scope, serializes concurrent appends, and replays after restart", async () => {
  const { directory, state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("same-task", "task.created", "create", {
      kind: "task.created",
      requestFingerprint: "1".repeat(64),
    }),
  );
  await Promise.all([
    tasks.append(
      session(),
      taskInput("same-task", "task.progressed", "progress-a", {
        kind: "task.progressed",
        message: "Step A",
      }),
    ),
    tasks.append(
      session(),
      taskInput("same-task", "task.progressed", "progress-b", {
        kind: "task.progressed",
        message: "Step B",
      }),
    ),
  ]);
  const original = await tasks.append(
    session(),
    taskInput("same-task", "task.progressed", "replay", {
      kind: "task.progressed",
      message: "Step C",
    }),
  );
  const replay = await tasks.append(
    session(),
    taskInput("same-task", "task.progressed", "replay", {
      kind: "task.progressed",
      message: "Step C",
    }),
  );
  assert.equal(replay.appended, false);
  assert.equal(replay.event.id, original.event.id);
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("same-task", "task.progressed", "replay", {
        kind: "task.progressed",
        message: "Changed step",
      }),
    ),
    TaskEventIdempotencyConflictError,
  );
  assert.equal((await tasks.events(session(), "same-task")).length, 4);
  assert.equal(
    (await tasks.events(session({ tenantId: "tenant-2" }), "same-task")).length,
    0,
  );
  assert.equal(
    (await tasks.events(session({ userId: "user-2" }), "same-task")).length,
    0,
  );
  assert.equal(
    (await tasks.events(session({ workspaceId: "workspace-2" }), "same-task"))
      .length,
    0,
  );
  state.close();

  const restarted = new TransactionalTaskEventStoreV2(
    new LocalStateStore({
      databasePath: join(directory, "profile.sqlite"),
      keyProvider: profileKey,
      profileId: "profile-1",
    }),
  );
  assert.equal(
    (await restarted.replay(session(), "same-task")).events.length,
    4,
  );
});

test("v2 rejects duplicate terminal and completed tool calls even under another idempotency key", async () => {
  const { state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("task-completion", "task.created", "create", {
      kind: "task.created",
      requestFingerprint: "2".repeat(64),
    }),
  );
  await tasks.append(
    session(),
    taskInput("task-completion", "tool.started", "tool-start-1", {
      kind: "tool.started",
      requestHash: "3".repeat(64),
      toolCallId: "call-1",
      toolName: "source.search",
    }),
  );
  await tasks.append(
    session(),
    taskInput("task-completion", "tool.completed", "tool-complete-1", {
      kind: "tool.completed",
      resultHash: "4".repeat(64),
      toolCallId: "call-1",
    }),
  );
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("task-completion", "tool.completed", "tool-complete-2", {
        kind: "tool.completed",
        resultHash: "4".repeat(64),
        toolCallId: "call-1",
      }),
    ),
    TaskEventIntegrityError,
  );
  await tasks.append(
    session(),
    taskInput("task-completion", "task.completed", "complete", {
      kind: "task.completed",
      resultHash: "5".repeat(64),
    }),
  );
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("task-completion", "task.completed", "complete-2", {
        kind: "task.completed",
        resultHash: "5".repeat(64),
      }),
    ),
    TaskEventIntegrityError,
  );
  state.close();
});

test("v2 requires an active tool start and treats cancellation as terminal", async () => {
  const { state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("task-cancel", "task.created", "create", {
      kind: "task.created",
      requestFingerprint: "7".repeat(64),
    }),
  );
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("task-cancel", "tool.completed", "complete-without-start", {
        kind: "tool.completed",
        resultHash: "8".repeat(64),
        toolCallId: "call-unstarted",
      }),
    ),
    TaskEventIntegrityError,
  );
  await tasks.append(
    session(),
    taskInput("task-cancel", "task.cancelled", "cancel", {
      kind: "task.cancelled",
      reason: "Founder cancelled the task",
    }),
  );
  assert.equal(
    (await tasks.replay(session(), "task-cancel")).status,
    "cancelled",
  );
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("task-cancel", "task.progressed", "late-progress", {
        kind: "task.progressed",
        message: "This must not be accepted",
      }),
    ),
    TaskEventIntegrityError,
  );
  state.close();
});

test("v2 does not complete a task with an active tool call", async () => {
  const { state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("task-active-tool", "task.created", "create", {
      kind: "task.created",
      requestFingerprint: "9".repeat(64),
    }),
  );
  await tasks.append(
    session(),
    taskInput("task-active-tool", "tool.started", "tool-start", {
      kind: "tool.started",
      requestHash: "a".repeat(64),
      toolCallId: "call-active",
      toolName: "source.search",
    }),
  );
  await assert.rejects(
    tasks.append(
      session(),
      taskInput("task-active-tool", "task.completed", "complete", {
        kind: "task.completed",
        resultHash: "b".repeat(64),
      }),
    ),
    TaskEventIntegrityError,
  );
  state.close();
});

test("v2 fails closed when a decrypted event does not verify against the chain", async () => {
  const { state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("task-tamper", "task.created", "create", {
      kind: "task.created",
      requestFingerprint: "6".repeat(64),
    }),
  );
  const first = (await tasks.events(session(), "task-tamper"))[0];
  if (!first) throw new Error("Expected initial task event.");
  state.transaction((transaction) =>
    transaction.write({
      payload: {
        ...first,
        eventHash: "0".repeat(64),
        id: "tampered-event",
        previousHash: first.eventHash,
        sequence: 2,
      },
      resourceId: "task-tamper",
      scope,
      sequence: 2,
      table: "task_events",
    }),
  );
  await assert.rejects(
    tasks.events(session(), "task-tamper"),
    TaskEventIntegrityError,
  );
  state.close();
});

test("v2 task index is scoped and survives restart", async () => {
  const { directory, state, tasks } = await v2Store();
  await tasks.append(
    session(),
    taskInput("indexed-task", "task.created", "indexed-create", {
      descriptor: { family: "repository_review", name: "Review FieldRadar" },
      kind: "task.created",
      requestFingerprint: "9".repeat(64),
    }),
  );
  assert.deepEqual(tasks.listTaskIds(session()), ["indexed-task"]);
  assert.deepEqual(
    tasks.listTaskIds(session({ workspaceId: "other-workspace" })),
    [],
  );
  state.close();
  const restarted = new LocalStateStore({
    databasePath: join(directory, "profile.sqlite"),
    keyProvider: profileKey,
    profileId: "profile-1",
  });
  assert.deepEqual(
    new TransactionalTaskEventStoreV2(restarted).listTaskIds(session()),
    ["indexed-task"],
  );
  restarted.close();
});
