import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  // Deep review Finding 1: cloud/DB/git/docker/money/nested MCP actions
  ...[
    "terraform destroy -auto-approve",
    "gh repo delete o/r --yes",
    "dropdb prod",
    "aws s3 rm s3://b --recursive",
    "aws ec2 terminate-instances --instance-ids i-123",
    "gcloud projects delete my-proj",
    "kubectl delete deployment web",
    "heroku apps:destroy --app my-app",
    "fly apps destroy my-app",
    "vercel rm my-app",
    "netlify sites:delete my-site",
    "supabase db reset",
    "prisma migrate reset",
    "wrangler d1 delete prod-db",
    "wrangler r2 object delete bucket/key",
    "redis-cli FLUSHALL",
    'mongosh --eval "db.dropDatabase()"',
    "git push --force origin main",
    "git push --delete origin feature-x",
    "git push origin :main",
    "git reflog expire --expire=now --all",
    "git worktree remove --force ../wt",
    "docker compose down -v",
    "docker compose down",
    "docker-compose down",
    "docker volume rm data",
    "docker system prune -af",
    "docker rm -f web",
    "> notes.md",
    "tee notes.md < /dev/null",
    "printf '' | tee notes.md",
    "npm unpublish my-pkg@1.0.0",
    "npx prisma migrate reset --force",
    "npx wrangler d1 delete db",
    "npx vercel rm site --yes",
    "pnpm dlx prisma migrate reset --force",
    "pnpm exec wrangler d1 delete db",
    "yarn dlx vercel rm site --yes",
    "bunx wrangler d1 delete db",
    "npm exec --yes -- prisma migrate reset --force",
    "git tag -d v1.0.0",
    "perl -e 'unlink \"notes.txt\"'",
    "cp /dev/null notes.txt",
    "stripe refunds create --payment-intent pi_123",
    "stripe payouts create --amount 1000",
  ].map((command): readonly [string, ToolWriteRequestV1] => [
    `shell ${command}`,
    request({
      kind: "code.host_run",
      payload: { command, workspace: "ws_1234567890ab" },
      toolName: "code.host_run",
    }),
  ]),
  [
    "MCP place_order",
    request({
      payload: { arguments: {}, server: "shop", tool: "place_order" },
      toolName: "mcp__shop__place_order",
    }),
  ],
  [
    "MCP create_order_instruction",
    request({
      payload: {
        arguments: {},
        server: "shop",
        tool: "create_order_instruction",
      },
      toolName: "mcp__shop__create_order_instruction",
    }),
  ],
  [
    "MCP drop_database",
    request({
      payload: { arguments: {}, server: "db", tool: "drop_database" },
      toolName: "mcp__db__drop_database",
    }),
  ],
  [
    "MCP book_flight",
    request({
      payload: { arguments: {}, server: "travel", tool: "book_flight" },
      toolName: "mcp__travel__book_flight",
    }),
  ],
  [
    "MCP create_invoice",
    request({
      payload: { arguments: {}, server: "billing", tool: "create_invoice" },
      toolName: "mcp__billing__create_invoice",
    }),
  ],
  [
    "MCP nested operation list delete",
    request({
      payload: {
        arguments: { operations: [{ id: "1", type: "delete" }] },
        server: "api",
        tool: "batch",
      },
      toolName: "mcp__api__batch",
    }),
  ],
  [
    "MCP nested batch method DELETE",
    request({
      payload: {
        arguments: { requests: [{ method: "DELETE", path: "/items/1" }] },
        server: "api",
        tool: "batch_http",
      },
      toolName: "mcp__api__batch_http",
    }),
  ],
  [
    "MCP nested command array rm -rf",
    request({
      payload: {
        arguments: { nested: { command: ["rm", "-rf", "x"] } },
        server: "runner",
        tool: "run",
      },
      toolName: "mcp__runner__run",
    }),
  ],
  [
    "MCP GraphQL deleteIssue mutation",
    request({
      payload: {
        arguments: {
          query: 'mutation { deleteIssue(id: "123") { success } }',
        },
        server: "linear",
        tool: "graphql",
      },
      toolName: "mcp__linear__graphql",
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
  [
    "ordinary git push",
    request({
      kind: "code.host_run",
      payload: {
        command: "git push origin feature-x",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "npm test redirecting to log",
    request({
      kind: "code.host_run",
      payload: {
        command: "npm test > out.log 2>&1",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "pnpm build redirecting to build.log",
    request({
      kind: "code.host_run",
      payload: {
        command: "pnpm build > build.log",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "node codegen redirecting to src/generated.ts",
    request({
      kind: "code.host_run",
      payload: {
        command: "node gen.js > src/generated.ts",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "cat creating src/new.ts",
    request({
      kind: "code.host_run",
      payload: {
        command: "cat > src/new.ts",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "tee appending to notes.md",
    request({
      kind: "code.host_run",
      payload: {
        command: "tee -a notes.md",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "docker compose ps",
    request({
      kind: "code.host_run",
      payload: {
        command: "docker compose ps",
        workspace: "ws_1234567890ab",
      },
      toolName: "code.host_run",
    }),
  ],
  [
    "read-only annotated MCP tool",
    request({
      payload: {
        arguments: {},
        mcpAnnotations: { readOnlyHint: true },
        server: "custom",
        tool: "inspect_state",
      },
      toolName: "mcp__custom__inspect_state",
    }),
  ],
  [
    "explicitly non-destructive annotated MCP tool",
    request({
      payload: {
        arguments: {},
        mcpAnnotations: { destructiveHint: false, readOnlyHint: false },
        server: "custom",
        tool: "create_note",
      },
      toolName: "mcp__custom__create_note",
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

test("Bypass asks for unannotated non-read MCP tools unless explicitly allowed by the owner", () => {
  const unannotated = request({
    payload: {
      arguments: { title: "Update" },
      mcpAnnotations: { readOnlyHint: false },
      server: "custom",
      tool: "mutate_record",
    },
    toolName: "mcp__custom__mutate_record",
  });
  const bypassOnly = new ApprovalBrokerV1({
    isBypassPermissionsEnabled: () => true,
  });
  assert.equal(bypassOnly.isAutoApproved(unannotated), false);
  assert.equal(bypassOnly.evaluatePolicy(unannotated).allowed, false);

  // Explicit owner allow rule STILL permits a benign unannotated tool:
  const explicitlyAllowed = new ApprovalBrokerV1({
    alwaysAllowedStore: { allowAlways: () => {}, isAlwaysAllowed: () => true },
    isBypassPermissionsEnabled: () => true,
  });
  assert.equal(explicitlyAllowed.isAutoApproved(unannotated), true);
});

test("Bypass allows safe stdout redirects in a Git repo and asks when overwriting untracked or dirty files", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-bypass-redir-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "generated.ts"),
      "export const generated = true;\n",
    );
    execFileSync("git", ["add", "src/generated.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

    const broker = new ApprovalBrokerV1({
      isBypassPermissionsEnabled: () => true,
    });

    const hostReq = (command: string) =>
      request({
        fields: [{ label: "Folder", value: repoDir }],
        kind: "code.host_run",
        payload: { command, cwd: repoDir, workspace: "ws_1234567890ab" },
        toolName: "code.host_run",
      });

    // All 4 everyday coding redirect commands pass in Bypass:
    for (const safeCmd of [
      "npm test > out.log 2>&1",
      "pnpm build > build.log",
      "node gen.js > src/generated.ts",
      "cat > src/new.ts",
    ]) {
      assert.equal(approvalSafetyFloor(hostReq(safeCmd)), undefined, safeCmd);
      assert.equal(broker.isAutoApproved(hostReq(safeCmd)), true, safeCmd);
    }

    // Overwriting an existing untracked file asks (including via tee):
    writeFileSync(join(repoDir, "notes.md"), "important draft\n");
    assert.equal(
      approvalSafetyFloor(hostReq("echo wipe > notes.md")),
      "data_deletion",
    );
    assert.equal(broker.isAutoApproved(hostReq("echo wipe > notes.md")), false);
    assert.equal(
      approvalSafetyFloor(hostReq("tee notes.md < /dev/null")),
      "data_deletion",
    );
    assert.equal(
      broker.isAutoApproved(hostReq("tee notes.md < /dev/null")),
      false,
    );
    assert.equal(approvalSafetyFloor(hostReq("tee -a notes.md")), undefined);
    assert.equal(broker.isAutoApproved(hostReq("tee -a notes.md")), true);
    assert.equal(
      approvalSafetyFloor(hostReq("printf '' | tee brand-new.md")),
      undefined,
    );
    assert.equal(
      broker.isAutoApproved(hostReq("printf '' | tee brand-new.md")),
      true,
    );

    // Overwriting a dirty Git-tracked file asks (both `>` and `tee`):
    writeFileSync(
      join(repoDir, "src", "generated.ts"),
      "export const generated = false;\n",
    );
    assert.equal(
      approvalSafetyFloor(hostReq("node gen.js > src/generated.ts")),
      "data_deletion",
    );
    assert.equal(
      broker.isAutoApproved(hostReq("node gen.js > src/generated.ts")),
      false,
    );
    assert.equal(
      approvalSafetyFloor(hostReq("printf '' | tee src/generated.ts")),
      "data_deletion",
    );
    assert.equal(
      broker.isAutoApproved(hostReq("printf '' | tee src/generated.ts")),
      false,
    );
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
  }
});
