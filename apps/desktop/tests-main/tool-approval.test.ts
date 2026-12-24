import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import { LocalStateStore } from "@teyrin/local-state";

import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import {
  approvalText,
  ToolWriteGate,
  type ToolApprovalDecisionV1,
} from "../src/main/tool-approval.js";

const scope = {
  tenantId: "tenant_test",
  userId: "user_test",
  workspaceId: "workspace_test",
} as const;
const authority = { deviceId: "device_test", scope, sessionEpoch: 1 };

function request(toolCallId: string): ToolWriteRequestV1 {
  return {
    destination: "Gmail · me@example.com",
    fields: [
      { label: "To", value: "alex@example.com" },
      { label: "Subject", value: "Thursday" },
      { label: "Body", value: "See you at 10.\nSam" },
    ],
    kind: "google.gmail.send",
    payload: { subject: "Thursday", to: ["alex@example.com"] },
    question: "Send this email?",
    toolCallId,
    toolName: "gmail.send",
  };
}

function harness(decisions: ToolApprovalDecisionV1[]) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-approval-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(3),
        keyId: "key_test",
      }),
    },
    profileId: "approval_test",
  });
  const ledger = new TrustedActionRepositoryV1(store, scope);
  const asked: ToolWriteRequestV1[] = [];
  const allowed = new Set<string>();
  const gate = new ToolWriteGate({
    approve: async (shown) => {
      asked.push(shown);
      return decisions.shift() ?? { alwaysAllow: false, approved: false };
    },
    authority,
    ledger,
    preferences: {
      allowAlways: (tool) => allowed.add(tool),
      isAlwaysAllowed: (tool) => allowed.has(tool),
    },
    taskId: "task_chat",
  });
  return {
    allowed,
    asked,
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    gate,
    ledger,
  };
}

test("the approval card shows exactly what will be sent", () => {
  assert.equal(
    approvalText(request("call_1")),
    "Gmail · me@example.com\n\nTo: alex@example.com\nSubject: Thursday\nBody:\nSee you at 10.\nSam",
  );
});

test("an approved write runs once, is verified, and is never repeated", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  try {
    let sent = 0;
    const execute = async () => {
      sent += 1;
      return { message: "Sent (message id m1)." };
    };
    assert.deepEqual(await gate.run(request("call_1"), execute), {
      message: "Sent (message id m1).",
      status: "done",
    });
    assert.equal(asked.length, 1);
    assert.equal(ledger.list()[0]?.status, "verified");
    const again = await gate.run(request("call_1"), execute);
    assert.equal(again.status, "not_repeated");
    assert.equal(sent, 1, "a resumed run cannot send the same email twice");
    assert.equal(asked.length, 1);
  } finally {
    close();
  }
});

test("a declined write does nothing and stays declined", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: false, approved: false },
  ]);
  try {
    let sent = 0;
    const execute = async () => {
      sent += 1;
      return { message: "Sent." };
    };
    assert.deepEqual(await gate.run(request("call_2"), execute), {
      status: "declined",
    });
    assert.equal(ledger.list()[0]?.status, "cancelled");
    assert.deepEqual(await gate.run(request("call_2"), execute), {
      status: "declined",
    });
    assert.equal(sent, 0);
    assert.equal(asked.length, 1, "it is not asked again");
  } finally {
    close();
  }
});

test("always allow skips the card for that tool from then on", async () => {
  const { allowed, asked, close, gate } = harness([
    { alwaysAllow: true, approved: true },
  ]);
  try {
    const execute = async () => ({ message: "Sent." });
    await gate.run(request("call_3"), execute);
    assert.deepEqual([...allowed], ["gmail.send"]);
    assert.equal((await gate.run(request("call_4"), execute)).status, "done");
    assert.equal(asked.length, 1);
  } finally {
    close();
  }
});

test("a failed or interrupted write is reported and not retried blindly", async () => {
  const { close, gate, ledger } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  try {
    const failed = await gate.run(request("call_5"), async () => {
      throw new Error("Gmail refused: Bearer ya29.secret-token");
    });
    assert.equal(failed.status, "failed");
    assert.doesNotMatch(
      failed.status === "failed" ? failed.message : "",
      /ya29/,
      "provider errors never echo a token",
    );
    assert.equal(ledger.list()[0]?.status, "reconciliation_required");
    let ran = false;
    const retried = await gate.run(request("call_5"), async () => {
      ran = true;
      return { message: "Sent." };
    });
    assert.equal(retried.status, "not_repeated");
    assert.equal(ran, false);
  } finally {
    close();
  }
});

test("GitHub writes are always-allowed per repository, never by tool name", async () => {
  const { canAlwaysAllowRuleKey, resolveApprovalRuleKey } =
    await import("../src/main/tool-approval.js");
  const request = (toolName: string, payload: Record<string, string>) => ({
    destination: "GitHub",
    fields: [],
    kind: "github.pull_request.create",
    payload,
    question: "?",
    toolCallId: "c1",
    toolName,
  });
  assert.equal(
    resolveApprovalRuleKey(
      request("github.create_pull_request", { repository: "Acme/AlphaLab" }),
    ),
    "github.create_pull_request:acme/alphalab",
  );
  assert.equal(
    resolveApprovalRuleKey(request("github.comment", {})),
    "github.comment:unscoped",
  );
  assert.equal(
    resolveApprovalRuleKey(
      request("github.comment", { repository: "../../etc" }),
    ),
    "github.comment:unscoped",
  );
  assert.equal(canAlwaysAllowRuleKey("github.comment:acme/alphalab"), true);
  assert.equal(canAlwaysAllowRuleKey("github.comment:unscoped"), false);
  assert.equal(canAlwaysAllowRuleKey("github.create_pull_request"), false);
  assert.equal(
    resolveApprovalRuleKey(request("gmail.send", { repository: "a/b" })),
    "gmail.send",
  );
});
