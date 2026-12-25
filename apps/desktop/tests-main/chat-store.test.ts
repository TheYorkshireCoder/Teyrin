import assert from "node:assert/strict";
import test from "node:test";

import { createChatStore } from "../src/renderer/store/chat-store.js";

test("concurrent streams across conversations stay completely isolated when switching chats", () => {
  const store = createChatStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  store.setActiveConversation("conv-a");
  store.startStream({
    conversationId: "conv-a",
    runId: "run-a",
    messageId: "msg-a-1",
    route: {
      provider: "anthropic",
      model: "claude-sonnet",
      displayName: "Claude Sonnet",
    },
  });

  store.applyRunEvent("run-a", {
    type: "thinking_delta",
    delta: "Planning A...",
    seq: 1,
  });
  store.applyRunEvent("run-a", { type: "text_delta", delta: "Hello ", seq: 2 });

  // Switch to conversation B while A is still streaming
  store.setActiveConversation("conv-b");
  store.startStream({
    conversationId: "conv-b",
    runId: "run-b",
    messageId: "msg-b-1",
  });

  // Interleaved events for both runs
  store.applyRunEvent("run-b", {
    type: "text_delta",
    delta: "Report B",
    seq: 1,
  });
  store.applyRunEvent("run-a", { type: "text_delta", delta: "from A", seq: 3 });
  store.applyRunEvent("run-a", {
    type: "tool_progress",
    seq: 4,
    step: {
      id: "step-1",
      name: "web.search",
      label: "Search web",
      phase: "running",
      status: "running",
      round: 1,
    },
  });
  store.applyRunEvent("run-a", {
    type: "tool_progress",
    seq: 5,
    step: {
      id: "step-1",
      name: "web.search",
      label: "Search web",
      phase: "done",
      outputPreview: "3 results",
      status: "completed",
      durationMs: 140,
      round: 1,
    },
  });

  const midState = store.getState();
  assert.equal(midState.activeConversationId, "conv-b");
  assert.equal(
    midState.streamsByConversationId["conv-a"]?.content,
    "Hello from A",
  );
  assert.equal(
    midState.streamsByConversationId["conv-a"]?.thinking,
    "Planning A...",
  );
  assert.equal(midState.streamsByConversationId["conv-a"]?.toolSteps.length, 1);
  assert.equal(
    midState.streamsByConversationId["conv-a"]?.toolSteps[0]?.status,
    "completed",
  );
  assert.equal(midState.streamsByConversationId["conv-b"]?.content, "Report B");

  // Duplicate or stale sequence numbers are ignored
  store.applyRunEvent("run-a", {
    type: "text_delta",
    delta: "DUPLICATE",
    seq: 3,
  });
  assert.equal(
    store.getState().streamsByConversationId["conv-a"]?.content,
    "Hello from A",
  );

  // Complete A while B remains active
  store.applyRunEvent("run-a", {
    type: "completed",
    seq: 6,
    usage: { promptTokens: 120, completionTokens: 45, costUsd: 0.002 },
  });

  const afterComplete = store.getState();
  assert.equal(afterComplete.streamsByConversationId["conv-a"], undefined);
  assert.equal(afterComplete.conversationIdByRunId["run-a"], undefined);
  assert.ok(afterComplete.streamsByConversationId["conv-b"]);

  const msgA = afterComplete.messagesByConversationId["conv-a"]?.[0];
  assert.equal(msgA?.content, "Hello from A");
  assert.equal(msgA?.thinking, "Planning A...");
  assert.equal(msgA?.streaming, false);
  assert.equal(msgA?.usage?.completionTokens, 45);

  unsub();
  const countBefore = notifications;
  store.setCommandPaletteOpen(true);
  assert.equal(notifications, countBefore);
});

test("hydrating a conversation preserves an in-flight active stream", () => {
  const store = createChatStore();
  store.startStream({
    conversationId: "conv-1",
    runId: "run-1",
    messageId: "msg-live",
  });
  store.applyRunEvent("run-1", {
    type: "text_delta",
    delta: "Streaming now",
    seq: 1,
  });

  store.hydrateConversation("conv-1", [
    {
      id: "msg-0",
      role: "user",
      content: "Previous prompt",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

  const msgs = store.getState().messagesByConversationId["conv-1"] ?? [];
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.content, "Previous prompt");
  assert.equal(msgs[1]?.id, "msg-live");
  assert.equal(msgs[1]?.content, "Streaming now");
  assert.equal(msgs[1]?.streaming, true);
});

test("manages per-conversation drafts, pending approvals, split-pane drawer, and command palette", () => {
  const store = createChatStore();

  // Drafts per conversation
  store.setDraft("conv-1", "Draft one");
  store.setDraft("conv-2", "Draft two");
  assert.equal(store.getState().draftsByConversationId["conv-1"], "Draft one");
  assert.equal(store.getState().draftsByConversationId["conv-2"], "Draft two");
  store.clearDraft("conv-1");
  assert.equal(store.getState().draftsByConversationId["conv-1"], undefined);

  // Pending inline approvals
  store.upsertPendingApproval({
    approvalId: "appr-1",
    nonce: "nonce-1",
    conversationId: "conv-2",
    runId: "run-2",
    toolName: "github.create_comment",
    title: "Post GitHub comment",
    summary: "Comment on PR #12",
    payloadText: '{"body":"Looks good"}',
    effectClass: "write",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(store.getState().pendingApprovals.length, 1);
  store.removePendingApproval("appr-1");
  assert.equal(store.getState().pendingApprovals.length, 0);

  // Split-pane drawer
  store.openDrawer("sources", { selectedId: "cite-1", title: "Sources" });
  assert.equal(store.getState().drawer.kind, "sources");
  assert.equal(store.getState().drawer.selectedId, "cite-1");
  store.selectDrawerItem("cite-2");
  assert.equal(store.getState().drawer.selectedId, "cite-2");
  store.closeDrawer();
  assert.equal(store.getState().drawer.kind, "none");

  // Command palette
  assert.equal(store.getState().commandPaletteOpen, false);
  store.toggleCommandPalette();
  assert.equal(store.getState().commandPaletteOpen, true);
  store.setCommandPaletteOpen(false);
  assert.equal(store.getState().commandPaletteOpen, false);
});

test("handles stream failure, cancellation, and conversation cleanup cleanly", () => {
  const store = createChatStore();
  store.setActiveConversation("conv-x");
  store.startStream({
    conversationId: "conv-x",
    runId: "run-x",
    messageId: "msg-x",
  });
  store.applyRunEvent("run-x", {
    type: "approval_wait",
    waiting: true,
    seq: 1,
  });
  assert.equal(
    store.getState().streamsByConversationId["conv-x"]?.status,
    "awaiting_approval",
  );
  store.applyRunEvent("run-x", {
    type: "failed",
    seq: 2,
    error: {
      code: "RATE_LIMIT",
      message: "Try again shortly",
      retryable: true,
    },
  });
  assert.equal(store.getState().streamsByConversationId["conv-x"], undefined);
  assert.equal(
    store.getState().messagesByConversationId["conv-x"]?.[0]?.error?.code,
    "RATE_LIMIT",
  );
  assert.equal(
    store.getState().messagesByConversationId["conv-x"]?.[0]?.streaming,
    false,
  );

  store.removeConversation("conv-x");
  assert.equal(store.getState().activeConversationId, null);
  assert.equal(store.getState().messagesByConversationId["conv-x"], undefined);
});

test("upsertToolStep merges mismatched running/completed IDs in place and terminal events sweep lingering running steps", () => {
  const store = createChatStore();
  store.startStream({
    conversationId: "conv-steps",
    runId: "run-steps",
    messageId: "msg-steps",
  });

  // Running step arrives with fallback synthetic ID and generic label
  store.applyRunEvent("run-steps", {
    type: "tool_progress",
    seq: 1,
    step: {
      id: "2-Reading code…",
      name: "Reading code…",
      label: "Reading code…",
      phase: "running",
      argsPreview: '{"path":"src/index.ts"}',
      status: "running",
      round: 2,
    },
  });

  // Completed step arrives with real call ID and completed label
  store.applyRunEvent("run-steps", {
    type: "tool_progress",
    seq: 2,
    step: {
      id: "call_xyz",
      name: "code.read",
      label: "Read code",
      phase: "completed",
      outputPreview: "42 lines",
      status: "completed",
      durationMs: 35,
      round: 2,
    },
  });

  const midSteps =
    store.getState().streamsByConversationId["conv-steps"]?.toolSteps ?? [];
  assert.equal(midSteps.length, 1);
  assert.equal(midSteps[0]?.id, "call_xyz");
  assert.equal(midSteps[0]?.status, "completed");
  assert.equal(midSteps[0]?.argsPreview, '{"path":"src/index.ts"}');

  // Add a second running step that never receives a completion event before the stream fails
  store.applyRunEvent("run-steps", {
    type: "tool_progress",
    seq: 3,
    step: {
      id: "3-code.grep",
      name: "code.grep",
      label: "Searching code…",
      phase: "running",
      status: "running",
      round: 3,
    },
  });

  store.applyRunEvent("run-steps", {
    type: "failed",
    seq: 4,
    error: { message: "Provider rate limit reached.", retryable: true },
  });

  const failedMsg =
    store.getState().messagesByConversationId["conv-steps"]?.[0];
  assert.equal(failedMsg?.toolSteps?.length, 2);
  assert.equal(failedMsg?.toolSteps?.[0]?.status, "completed");
  assert.equal(failedMsg?.toolSteps?.[1]?.status, "failed");
  assert.equal(
    failedMsg?.toolSteps?.some((step) => step.status === "running"),
    false,
  );

  // Also verify terminal `completed` sweeps any lingering running step to `completed`
  store.startStream({
    conversationId: "conv-steps-2",
    runId: "run-steps-2",
    messageId: "msg-steps-2",
  });
  store.applyRunEvent("run-steps-2", {
    type: "tool_progress",
    seq: 1,
    step: {
      id: "1-code.read",
      name: "code.read",
      label: "Reading code…",
      phase: "running",
      status: "running",
      round: 1,
    },
  });
  store.applyRunEvent("run-steps-2", {
    type: "completed",
    seq: 2,
    finalContent: "Done.",
  });
  const completedMsg =
    store.getState().messagesByConversationId["conv-steps-2"]?.[0];
  assert.equal(completedMsg?.toolSteps?.[0]?.status, "completed");
});

test("Stop settles the Orchestrate card: no agent is left shown as working", () => {
  const store = createChatStore();
  store.setActiveConversation("conv-orch");
  store.startStream({
    conversationId: "conv-orch",
    runId: "run-orch",
    messageId: "msg-orch",
  });
  store.applyStreamEvent("conv-orch", "run-orch", {
    type: "orchestration_updated",
    orchestration: {
      agents: [
        {
          currentActivity: "Planning the work",
          id: "architect-1",
          label: "Architect",
          role: "architect",
          startedAt: "2026-12-03T10:00:00.000Z",
          status: "running",
        },
      ],
      canPause: true,
      cloudEscalated: false,
      currentStage: "Architecting",
      goal: "Audit then change one file",
      goalSteps: [{ id: "s1", status: "running", title: "Audit" }],
      localAttempts: 0,
      maxLocalRepairAttempts: 2,
      maxSpendUsd: 1,
      spentUsd: 0,
      status: "architecting",
      workPackageId: "wp-1",
    },
  });
  store.applyStreamEvent("conv-orch", "run-orch", { type: "cancelled" });
  const message = store.getState().messagesByConversationId["conv-orch"]?.[0];
  assert.equal(message?.orchestration?.status, "cancelled");
  assert.equal(message?.orchestration?.canPause, false);
  assert.equal(message?.orchestration?.agents?.[0]?.status, "paused");
  assert.equal(message?.orchestration?.agents?.[0]?.currentActivity, "Stopped");
  assert.equal(message?.orchestration?.goalSteps?.[0]?.status, "pending");
});

test("a stopped reply is labelled Stopped and keeps its estimated cost", () => {
  const store = createChatStore();
  store.setActiveConversation("conv-stop");
  store.startStream({
    conversationId: "conv-stop",
    runId: "run-stop",
    messageId: "msg-stop",
  });
  store.applyStreamEvent("conv-stop", "run-stop", {
    type: "cancelled",
    usage: { completionTokens: 40, costUsd: 0.0021, promptTokens: 900 },
  });
  const message = store.getState().messagesByConversationId["conv-stop"]?.[0];
  assert.equal(message?.stopped, true);
  assert.equal(message?.streaming, false);
  assert.equal(message?.usage?.costUsd, 0.0021);
});

test("what the model is writing is shown until the step starts or words arrive", () => {
  const store = createChatStore();
  store.setActiveConversation("conv-draft");
  store.startStream({
    conversationId: "conv-draft",
    messageId: "msg-draft",
    runId: "run-draft",
  });
  const draft = () =>
    store.getState().streamsByConversationId["conv-draft"]?.draft?.characters;
  const write = () =>
    store.applyRunEvent("run-draft", {
      draft: { characters: 1_200, toolName: "documents.create" },
      type: "tool_draft",
    });
  write();
  assert.equal(draft(), 1_200);
  store.applyRunEvent("run-draft", { delta: "Done.", type: "text_delta" });
  assert.equal(draft(), undefined);
  write();
  store.applyRunEvent("run-draft", {
    step: {
      id: "s1",
      label: "Creating the document",
      name: "documents.create",
      phase: "running",
      round: 1,
      status: "running",
    },
    type: "tool_progress",
  });
  assert.equal(draft(), undefined);
});
