import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import { LocalStateStore } from "@teyrin/local-state";

import {
  DEFAULT_COMPUTER_CONTROL_SETTINGS,
  isRoutineComputerAction,
  parseComputerControlSettings,
  withRoutineComputerApproval,
} from "../src/main/computer-approval.js";
import { COMPUTER_ACTION_KIND } from "../src/main/computer-tools.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import {
  ToolWriteGate,
  type ToolApprovalPolicyEvaluationV1,
} from "../src/main/tool-approval.js";

const SCOPE = {
  tenantId: "tenant_cc",
  userId: "user_cc",
  workspaceId: "workspace_cc",
} as const;
const AUTHORITY = { deviceId: "device_cc", scope: SCOPE, sessionEpoch: 1 };

function computerRequest(
  payload: Readonly<Record<string, string>>,
  toolCallId = "call_1",
): ToolWriteRequestV1 {
  const action = String(payload["action"]);
  return {
    destination: "Computer · Notes",
    fields: [{ label: "Action", value: action }],
    kind: COMPUTER_ACTION_KIND,
    payload,
    question: `Allow ${action}?`,
    toolCallId,
    toolName: action,
  };
}

test("computer control is on, with every action asking, until the owner changes it", () => {
  assert.deepEqual(DEFAULT_COMPUTER_CONTROL_SETTINGS, {
    autoApproveRoutine: false,
    enabled: true,
  });
  assert.deepEqual(
    parseComputerControlSettings({ autoApproveRoutine: true, enabled: true }),
    { autoApproveRoutine: true, enabled: true },
  );
  for (const bad of [null, {}, { enabled: "yes", autoApproveRoutine: true }]) {
    assert.throws(() => parseComputerControlSettings(bad), /invalid/u);
  }
});

test("routine actions in everyday apps count; mail, browsers, settings and sending keys do not", () => {
  const routine = [
    { action: "computer.open_app", app: "Notes" },
    { action: "computer.type", app: "Notes", text: "hello" },
    { action: "computer.key", app: "TextEdit", combo: "return" },
    { action: "computer.key", app: "Notes", combo: "cmd+s" },
    { action: "computer.scroll", app: "Preview" },
    { action: "computer.click", app: "Calculator", elementName: "7" },
    { action: "computer.click", app: "Microsoft Word" },
  ];
  for (const payload of routine) {
    assert.equal(
      isRoutineComputerAction(payload),
      true,
      JSON.stringify(payload),
    );
  }
  const alwaysAsk = [
    { action: "computer.open_app", app: "Mail" },
    { action: "computer.type", app: "Messages", text: "hi" },
    { action: "computer.type", app: "Google Chrome", text: "x" },
    { action: "computer.type", app: "Safari", text: "x" },
    { action: "computer.click", app: "System Settings" },
    { action: "computer.type", app: "1Password", text: "x" },
    { action: "computer.click", app: "Finder" },
    { action: "computer.type", app: "Terminal", text: "ls" },
    { action: "computer.type", app: "Slack", text: "x" },
    { action: "computer.key", app: "Notes", combo: "cmd+return" },
    { action: "computer.key", app: "Notes", combo: "cmd+q" },
    { action: "computer.key", app: "Notes", combo: "cmd+w" },
    { action: "computer.key", app: "Notes", combo: "cmd+delete" },
    { action: "computer.key", app: "Word", combo: "alt+f4" },
    { action: "computer.click", app: "Notes", elementName: "Delete Note" },
    { action: "computer.click", app: "Pages", elementName: "Send a copy" },
    { action: "computer.click", app: "Music", elementName: "Buy" },
    // No app identified: always ask.
    { action: "computer.type", text: "hello" },
    { action: "computer.type", app: "  ", text: "hello" },
    { action: "computer.inspect_ui", app: "Notes" },
  ];
  for (const payload of alwaysAsk) {
    assert.equal(
      isRoutineComputerAction(payload),
      false,
      JSON.stringify(payload),
    );
  }
  assert.equal(isRoutineComputerAction(undefined), false);
});

test("the approval wrapper lets deny rules win and only acts when switched on", () => {
  const typeInNotes = computerRequest({
    action: "computer.type",
    app: "Notes",
    text: "hello",
  });
  const on = { autoApproveRoutine: true, enabled: true };
  const off = { autoApproveRoutine: false, enabled: true };
  const none = (): ToolApprovalPolicyEvaluationV1 => ({});
  const deny = (): ToolApprovalPolicyEvaluationV1 => ({
    denied: true,
    reason: "deny rule",
  });

  assert.equal(
    withRoutineComputerApproval(none, on, COMPUTER_ACTION_KIND)(typeInNotes)
      .allowed,
    true,
  );
  assert.equal(
    withRoutineComputerApproval(none, off, COMPUTER_ACTION_KIND)(typeInNotes)
      .allowed,
    undefined,
  );
  const denied = withRoutineComputerApproval(
    deny,
    on,
    COMPUTER_ACTION_KIND,
  )(typeInNotes);
  assert.equal(denied.denied, true);
  assert.equal(denied.allowed, undefined);
  // The shared request kind is not enough: an MCP tool is never covered.
  const mcp = {
    ...typeInNotes,
    toolName: "mcp.notes.type",
  };
  assert.equal(
    withRoutineComputerApproval(none, on, COMPUTER_ACTION_KIND)(mcp).allowed,
    undefined,
  );
});

function gateHarness(
  evaluatePolicy: (
    request: ToolWriteRequestV1,
  ) => ToolApprovalPolicyEvaluationV1,
  alwaysAllowed: Set<string>,
) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-computer-approval-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: new Uint8Array(32).fill(5), keyId: "k" }),
    },
    profileId: "computer_approval_test",
  });
  const ledger = new TrustedActionRepositoryV1(store, SCOPE);
  const asked: string[] = [];
  const gate = new ToolWriteGate({
    approve: async (request) => {
      asked.push(request.toolName);
      return { alwaysAllow: true, approved: true };
    },
    authority: AUTHORITY,
    evaluatePolicy,
    ledger,
    preferences: {
      allowAlways: (key) => alwaysAllowed.add(key),
      isAlwaysAllowed: (key) => alwaysAllowed.has(key),
    },
    taskId: "task_cc",
  });
  return {
    asked,
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    gate,
    ledger,
  };
}

test("with the setting on, typing in Notes runs without a card and is still recorded; Mail still asks", async () => {
  const alwaysAllowed = new Set<string>();
  const harness = gateHarness(
    withRoutineComputerApproval(
      () => ({}),
      { autoApproveRoutine: true, enabled: true },
      COMPUTER_ACTION_KIND,
    ),
    alwaysAllowed,
  );
  try {
    let ran = 0;
    const execute = async () => {
      ran += 1;
      return { message: "done" };
    };
    const notes = await harness.gate.run(
      computerRequest({ action: "computer.type", app: "Notes", text: "hi" }),
      execute,
    );
    assert.equal(notes.status, "done");
    assert.deepEqual(harness.asked, []);
    assert.equal(ran, 1);
    assert.equal(harness.ledger.list().length, 1);

    const mail = await harness.gate.run(
      computerRequest(
        { action: "computer.type", app: "Mail", text: "hi" },
        "call_2",
      ),
      execute,
    );
    assert.equal(mail.status, "done");
    assert.deepEqual(harness.asked, ["computer.type"]);
    // "Always allow" from a card is never saved for computer actions.
    assert.equal(alwaysAllowed.size, 0);
  } finally {
    harness.close();
  }
});

test("a saved per-tool Always allow no longer skips the card for computer actions", async () => {
  const harness = gateHarness(() => ({}), new Set(["computer.type"]));
  try {
    const outcome = await harness.gate.run(
      computerRequest({ action: "computer.type", app: "Mail", text: "hi" }),
      async () => ({ message: "done" }),
    );
    assert.equal(outcome.status, "done");
    assert.deepEqual(harness.asked, ["computer.type"]);
  } finally {
    harness.close();
  }
});
