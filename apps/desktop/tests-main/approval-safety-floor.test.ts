import assert from "node:assert/strict";
import { test } from "node:test";

import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import { approvalSafetyFloor } from "../src/main/approval-safety-floor.js";
import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";

function request(patch: Partial<ToolWriteRequestV1>): ToolWriteRequestV1 {
  return {
    destination: "Browser · https://shop.example/basket",
    fields: [],
    kind: "mcp.tool.call",
    payload: {},
    question: "Allow?",
    toolCallId: "call_1",
    toolName: "browser.click",
    ...patch,
  };
}

const click = (label: string, url = "https://shop.example/basket") =>
  request({
    fields: [{ label: "Element text", value: label }],
    payload: { action: "browser.click", selector: "#b", url },
    requiresOneTimeApproval: true,
  });

const mustAsk: readonly (readonly [string, ToolWriteRequestV1])[] = [
  ["Place order click", click("Place order")],
  ["Buy now click", click("Buy now")],
  ["Delete account click", click("Delete my account")],
  [
    "vague button on a checkout page",
    click("Continue", "https://shop.example/checkout/step-3"),
  ],
  [
    "Pay now form",
    request({
      fields: [{ label: "Summary", value: "Pay now" }],
      payload: {
        action: "browser.submit",
        formAction: "/go",
        url: "https://a.example/",
      },
      toolName: "browser.submit",
    }),
  ],
  ["unread form", request({ safetyFloor: "unverified" })],
  ["stripe.create_payment", request({ toolName: "stripe.create_payment" })],
  ["stripe_create_refund", request({ toolName: "stripe_create_refund" })],
  ["createCharge", request({ toolName: "stripe.createCharge" })],
  ["files.delete", request({ kind: "files.delete", toolName: "files.delete" })],
  [
    "MCP delete tool",
    request({
      payload: { arguments: {}, server: "gmail", tool: "delete_thread" },
      toolName: "mcp__gmail__run",
    }),
  ],
  [
    "MCP action argument",
    request({
      payload: { arguments: { action: "delete" }, server: "x", tool: "items" },
      toolName: "mcp__x__items",
    }),
  ],
  [
    "MCP destructive SQL",
    request({
      payload: {
        arguments: { sql: "DROP TABLE users" },
        server: "db",
        tool: "run_sql",
      },
      toolName: "mcp__db__run_sql",
    }),
  ],
  [
    "computer click on Buy",
    request({
      payload: {
        action: "computer.click",
        app: "Notes",
        elementName: "Buy now",
      },
      toolName: "computer.click",
    }),
  ],
  [
    "computer click at a bare point in a browser",
    request({
      payload: { action: "computer.click", app: "Google Chrome", x: 4, y: 9 },
      toolName: "computer.click",
    }),
  ],
  [
    "shell rm -rf ~/Documents",
    request({
      kind: "code.host_run",
      payload: { command: "rm -rf ~/Documents", workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ],
  [
    "shell rm important.txt",
    request({
      kind: "code.host_run",
      payload: { command: "rm important.txt", workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ],
  [
    "chained shell rm after build",
    request({
      kind: "code.host_run",
      payload: {
        command: "pnpm build && rm -rf /tmp/x",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "shell find -delete",
    request({
      kind: "code.host_run",
      payload: {
        command: "find . -name '*.log' -delete",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "shell git clean -fd",
    request({
      kind: "code.host_run",
      payload: { command: "git clean -fd", workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ],
  [
    "shell git reset --hard",
    request({
      kind: "code.host_run",
      payload: {
        command: "git reset --hard HEAD~1",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "PowerShell Remove-Item",
    request({
      kind: "code.host_run",
      payload: {
        command: "Remove-Item -Recurse -Force C:\\Docs",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "Windows cmd del",
    request({
      kind: "code.host_run",
      payload: {
        command: "del /f /s file.docx",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "shell sqlite3 DROP TABLE",
    request({
      kind: "code.host_run",
      payload: {
        command: 'sqlite3 app.db "DROP TABLE users;"',
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "inline node rmSync",
    request({
      kind: "code.host_run",
      payload: {
        command: "node -e \"require('fs').rmSync('/tmp/x')\"",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
];

const routine: readonly (readonly [string, ToolWriteRequestV1])[] = [
  ["Next page click", click("Next page")],
  [
    "a folder named payments",
    request({
      kind: "code.host_run",
      payload: { command: "pnpm test", workspace: "ws_1234567890ab" },
      toolName: "code.host_run:ws_payments",
    }),
  ],
  [
    "deleting a project file, which Undo restores",
    request({ kind: "code.delete", toolName: "code.delete" }),
  ],
  [
    "listing payments",
    request({
      payload: { arguments: {}, server: "stripe", tool: "list_payments" },
      toolName: "mcp__stripe__list_payments",
    }),
  ],
  [
    "typing words about buying",
    request({
      fields: [{ label: "Value", value: "buy milk" }],
      payload: { action: "browser.type_confidential", selector: "#q" },
      toolName: "browser.type",
    }),
  ],
  [
    "npm run build",
    request({
      kind: "code.host_run",
      payload: { command: "npm run build", workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ],
  [
    "git commit mentioning remove",
    request({
      kind: "code.host_run",
      payload: {
        command: 'git commit -m "remove old cache"',
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "grep searching for rm -rf",
    request({
      kind: "code.host_run",
      payload: {
        command: 'grep -rn "rm -rf" src/',
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "echo deleted",
    request({
      kind: "code.host_run",
      payload: { command: 'echo "deleted"', workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ],
];

test("Bypass never approves a purchase, payment or data deletion", async () => {
  const broker = new ApprovalBrokerV1({
    alwaysAllowedStore: { allowAlways: () => {}, isAlwaysAllowed: () => true },
    isBypassPermissionsEnabled: () => true,
  });
  for (const [name, candidate] of mustAsk) {
    assert.ok(approvalSafetyFloor(candidate), name);
    assert.equal(broker.isAutoApproved(candidate), false, name);
    assert.equal(broker.evaluatePolicy(candidate).allowed, false, name);
    const pending = broker.requestApproval(candidate);
    const card = broker.listPending()[0];
    assert.ok(card, `${name} shows a card`);
    assert.equal(card.requiresOneTimeApproval, true, name);
    assert.throws(
      () =>
        broker.decide({
          approvalId: card.approvalId,
          decision: "always_allow",
          nonce: card.nonce,
        }),
      /individual approval/u,
      name,
    );
    broker.decide({
      approvalId: card.approvalId,
      decision: "deny",
      nonce: card.nonce,
    });
    assert.equal((await pending).approved, false, name);
  }
});

test("Bypass still covers routine work", () => {
  const broker = new ApprovalBrokerV1({
    isBypassPermissionsEnabled: () => true,
  });
  for (const [name, candidate] of routine) {
    assert.equal(approvalSafetyFloor(candidate), undefined, name);
    assert.equal(broker.isAutoApproved(candidate), true, name);
  }
});
