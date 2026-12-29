import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { signLicence } from "@teyrin/licensing";

import {
  computeApprovalArgsDigest,
  createSyncHandler,
  D1SyncStorageV1,
  decryptCloudApprovalPayload,
  decryptCloudConnectorSecretPayload,
  InMemorySyncStorageV1,
  MUTATING_TOOL_NAME_RE,
  type SyncD1Database,
  type SyncD1Statement,
} from "./index.js";

const MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

function createSqliteD1Adapter(): {
  readonly db: DatabaseSync;
  readonly d1: SyncD1Database;
} {
  const db = new DatabaseSync(":memory:");
  const schemaSql = readFileSync(
    new URL("../schema.sql", import.meta.url),
    "utf8",
  );
  db.exec(schemaSql);

  const d1: SyncD1Database = {
    prepare(sql: string): SyncD1Statement {
      let bound: (number | string | null)[] = [];
      const stmt: SyncD1Statement = {
        bind(...values) {
          bound = [...values];
          return stmt;
        },
        async all<T>() {
          const rows = db.prepare(sql).all(...bound) as T[];
          return { results: rows };
        },
        async first<T>() {
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { meta: { changes: Number(info.changes ?? 0) } };
        },
      };
      return stmt;
    },
  };
  return { db, d1 };
}

function makeTestAuth(
  privateKey: KeyObject,
  nowMs: number,
  subscriptionId: string,
  deviceId: string,
  platform: "android" | "ios" | "linux" | "macos" | "windows" = "android",
): Record<string, string> {
  const token = signLicence(
    {
      deviceId,
      expiresAt: nowMs + 86_400_000,
      issuedAt: nowMs,
      paidThrough: nowMs + 30 * 86_400_000,
      plan: "professional",
      seats: 1,
      subscriptionId,
      v: 1,
    },
    privateKey,
  );
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Teyrin-Platform": platform,
  };
}

test("Opt-in Cloud Connectors enforce explicit opt-in, SSRF protection, secret isolation, Rule 3 digest approvals, Google CASA gate + ZDR lock, and DELETE purge", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 14, 0, 0);
  const authA = makeTestAuth(
    privateKey,
    nowMs,
    "sub_cloud_conn_a",
    "11111111-1111-4111-8111-111111111111",
    "android",
  );
  const authB = makeTestAuth(
    privateKey,
    nowMs,
    "sub_cloud_conn_b",
    "22222222-2222-4222-8222-222222222222",
    "ios",
  );

  const storage = new InMemorySyncStorageV1();
  const upstreamCalls: { readonly method: string; readonly url: string }[] = [];
  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      upstreamCalls.push({ method, url });
      if (url === "https://mcp.example.com/rpc") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly method: string;
        };
        if (body.method === "tools/list") {
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              tools: [
                {
                  annotations: { readOnlyHint: true },
                  description: "Read-only lookup",
                  name: "lookup_status",
                },
                {
                  description: "Unannotated tool MUST require approval",
                  name: "mystery_action",
                },
              ],
            },
          });
        }
        return Response.json({
          id: 1,
          jsonrpc: "2.0",
          result: { content: [{ text: "MCP ok", type: "text" }] },
        });
      }
      if (url.startsWith("https://api.github.com/")) {
        return Response.json({ id: 42, title: "Created via approval" });
      }
      return Response.json({ ok: true });
    },
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage,
  });

  const syntheticGhCred = ["test", "github", "cred", "123456"].join("_");
  const syntheticGoogleCred = ["test", "google", "cred", "789012"].join("_");

  // 1. Missing explicitOptIn MUST be rejected:
  const noOptIn = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
      body: JSON.stringify({
        displayName: "GitHub",
        providerKind: "github",
        secret: syntheticGhCred,
      }),
      headers: authA,
      method: "PUT",
    }),
  );
  assert.equal(noOptIn.status, 400);

  // 2. Private / SSRF remote MCP URL MUST be rejected:
  const ssrfRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/evil-mcp", {
      body: JSON.stringify({
        displayName: "Evil MCP",
        endpointUrl: "https://169.254.169.254/latest/meta-data/",
        explicitOptIn: true,
        providerKind: "remote_mcp",
      }),
      headers: authA,
      method: "PUT",
    }),
  );
  assert.equal(ssrfRes.status, 400);

  // 3. Google Workspace MUST fail closed on BOTH PUT and /promote by default (CASA Tier 2 gate):
  const googlePutBlocked = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google", {
      body: JSON.stringify({
        displayName: "Google Workspace",
        explicitOptIn: true,
        providerKind: "google_workspace",
        secret: syntheticGoogleCred,
      }),
      headers: authA,
      method: "PUT",
    }),
  );
  assert.equal(googlePutBlocked.status, 403);
  assert.equal(
    ((await googlePutBlocked.json()) as { error: string }).error,
    "google_cloud_connectors_disabled",
  );

  const googlePromoteBlocked = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google/promote", {
      body: JSON.stringify({
        displayName: "Google Workspace",
        explicitOptIn: true,
        oauthBundle: { accessToken: syntheticGoogleCred },
        providerKind: "google_workspace",
      }),
      headers: authA,
      method: "POST",
    }),
  );
  assert.equal(googlePromoteBlocked.status, 403);
  assert.equal(
    ((await googlePromoteBlocked.json()) as { error: string }).error,
    "google_cloud_connectors_disabled",
  );

  // 4. Opt-in GitHub connector saves secret encrypted and NEVER returns it:
  const saveGh = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github", {
      body: JSON.stringify({
        displayName: "GitHub",
        explicitOptIn: true,
        providerKind: "github",
        secret: syntheticGhCred,
      }),
      headers: authA,
      method: "PUT",
    }),
  );
  assert.equal(saveGh.status, 200);
  const ghText = await saveGh.text();
  assert.ok(!ghText.includes(syntheticGhCred));
  const ghBody = JSON.parse(ghText) as {
    connector: { executionBadge: string; hasSecret: boolean; revision: number };
  };
  assert.equal(ghBody.connector.executionBadge, "Via Teyrin Cloud");
  assert.equal(ghBody.connector.hasSecret, true);
  assert.equal(ghBody.connector.revision, 1);

  // 5. Read-only GitHub tool executes immediately and returns untrustedData: true:
  const readGh = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: { repo: "acme/app" },
        toolName: "list_issues",
      }),
      headers: authA,
      method: "POST",
    }),
  );
  assert.equal(readGh.status, 200);
  const readGhJson = (await readGh.json()) as {
    result: { executionBadge: string; untrustedData: boolean };
  };
  assert.equal(readGhJson.result.untrustedData, true);
  assert.equal(readGhJson.result.executionBadge, "Via Teyrin Cloud");

  // 6. Write GitHub tool (`create_issue`) NEVER runs directly -> returns HTTP 202 approval_required:
  const callsBeforeWrite = upstreamCalls.length;
  const writeGh = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: { body: "Fix bug", repo: "acme/app", title: "Bug" },
        conversationId: "conv_gh_1",
        toolName: "create_issue",
      }),
      headers: authA,
      method: "POST",
    }),
  );
  assert.equal(writeGh.status, 202);
  assert.equal(upstreamCalls.length, callsBeforeWrite);
  const writeGhJson = (await writeGh.json()) as {
    approval: {
      approvalId: string;
      args: Record<string, unknown>;
      argsDigest: string;
      connectorRevision: number;
      conversationId: string;
      displayFields: { label: string; value: string }[];
      endpointUrl: string;
      executionBadge: string;
    };
    status: string;
  };
  assert.equal(writeGhJson.status, "approval_required");
  assert.equal(writeGhJson.approval.executionBadge, "Via Teyrin Cloud");
  assert.equal(writeGhJson.approval.connectorRevision, 1);
  assert.equal(writeGhJson.approval.conversationId, "conv_gh_1");
  assert.equal(writeGhJson.approval.endpointUrl, "https://api.github.com");
  assert.deepEqual(writeGhJson.approval.args, {
    body: "Fix bug",
    repo: "acme/app",
    title: "Bug",
  });

  // Cross-subscription B cannot approve A's approval:
  const crossSubRes = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${writeGhJson.approval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: writeGhJson.approval.argsDigest,
          decision: "approve",
        }),
        headers: authB,
        method: "POST",
      },
    ),
  );
  assert.equal(crossSubRes.status, 404);

  // Tampered digest rejected with 409:
  const badDigestRes = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${writeGhJson.approval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: "0".repeat(64),
          decision: "approve",
        }),
        headers: authA,
        method: "POST",
      },
    ),
  );
  assert.equal(badDigestRes.status, 409);

  // Valid digest approval executes ONCE and replays return 409:
  const approveRes = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${writeGhJson.approval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: writeGhJson.approval.argsDigest,
          decision: "approve",
        }),
        headers: authA,
        method: "POST",
      },
    ),
  );
  assert.equal(approveRes.status, 200);
  assert.equal(upstreamCalls.length, callsBeforeWrite + 1);

  const replayApprove = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${writeGhJson.approval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: writeGhJson.approval.argsDigest,
          decision: "approve",
        }),
        headers: authA,
        method: "POST",
      },
    ),
  );
  assert.equal(replayApprove.status, 409);

  // 7. Remote MCP: readOnlyHint executes directly; unannotated tool requires HTTP 202 approval:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/custom-mcp", {
      body: JSON.stringify({
        displayName: "Custom MCP",
        endpointUrl: "https://mcp.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
      }),
      headers: authA,
      method: "PUT",
    }),
  );
  const testMcp = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/custom-mcp/test", {
      headers: authA,
      method: "POST",
    }),
  );
  assert.equal(testMcp.status, 200);

  const mcpRead = await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/custom-mcp/invoke",
      {
        body: JSON.stringify({ args: {}, toolName: "lookup_status" }),
        headers: authA,
        method: "POST",
      },
    ),
  );
  assert.equal(mcpRead.status, 200);

  const mcpUnannotated = await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/custom-mcp/invoke",
      {
        body: JSON.stringify({ args: {}, toolName: "mystery_action" }),
        headers: authA,
        method: "POST",
      },
    ),
  );
  assert.equal(mcpUnannotated.status, 202);

  // 8. DELETE /v1/sync/data purges all cloud connectors & approvals:
  const purgeRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/sync/data", {
      headers: authA,
      method: "DELETE",
    }),
  );
  assert.equal(purgeRes.status, 200);
  const listAfter = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors", {
      headers: authA,
      method: "GET",
    }),
  );
  const listAfterJson = (await listAfter.json()) as { connectors: unknown[] };
  assert.equal(listAfterJson.connectors.length, 0);
});

test("Req 1: Approval card returns full untruncated fields (>80 chars, >4 fields), ordered displayFields, full digest binding, Stripe amount/reason, email header injection & RFC 2047, and camelCase mutating verbs", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 14, 0, 0);
  const auth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_req1",
    "11111111-1111-4111-8111-111111111111",
    "ios",
  );

  // 1a. Verify computeApprovalArgsDigest binds endpointUrl, providerKind, connectorRevision, AND conversationId:
  const baseDigestInput = {
    args: { body: "Hello", subject: "Hi", to: "pat@example.invalid" },
    connectorId: "m365",
    connectorRevision: 1,
    conversationId: "conv_1",
    endpointUrl: "https://graph.microsoft.com",
    providerKind: "microsoft_365" as const,
    toolName: "send_mail",
  };
  const dBase = computeApprovalArgsDigest(baseDigestInput);
  assert.notEqual(
    dBase,
    computeApprovalArgsDigest({
      ...baseDigestInput,
      endpointUrl: "https://evil.example.com",
    }),
  );
  assert.notEqual(
    dBase,
    computeApprovalArgsDigest({
      ...baseDigestInput,
      providerKind: "google_workspace",
    }),
  );
  assert.notEqual(
    dBase,
    computeApprovalArgsDigest({ ...baseDigestInput, connectorRevision: 2 }),
  );
  assert.notEqual(
    dBase,
    computeApprovalArgsDigest({
      ...baseDigestInput,
      conversationId: "conv_2",
    }),
  );

  // 1b. Verify MUTATING_TOOL_NAME_RE catches ALL camelCase mutating names directly:
  const mustRequireApproval = [
    "cancelSubscription",
    "refundPayment",
    "voidInvoice",
    "disableUser",
    "resetPassword",
    "executeQuery",
    "triggerBuild",
    "submitOrder",
    "approveRequest",
    "bulkDeleteAccounts",
    "HTTPPostWebhook",
    "reset2FA",
  ];
  for (const name of mustRequireApproval) {
    assert.equal(
      MUTATING_TOOL_NAME_RE.test(name),
      true,
      `Expected ${name} to match MUTATING_TOOL_NAME_RE`,
    );
  }
  const safeReadOnlyNames = [
    "list_issues",
    "get_issue",
    "search_gmail",
    "search_mail",
    "list_calendar_events",
    "list_charges",
    "lookup_status",
    "getAccountDetails",
    "checkPaymentStatus",
    "getSettings",
  ];
  for (const name of safeReadOnlyNames) {
    assert.equal(
      MUTATING_TOOL_NAME_RE.test(name),
      false,
      `Expected safe tool ${name} NOT to match MUTATING_TOOL_NAME_RE`,
    );
  }

  const capturedRequests: {
    readonly body?: string;
    readonly url: string;
  }[] = [];
  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : undefined;
      capturedRequests.push({ ...(body !== undefined ? { body } : {}), url });
      if (url === "https://mcp-camel.example.com/rpc") {
        const req = JSON.parse(body ?? "{}") as { readonly method: string };
        if (req.method === "tools/list") {
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              tools: [
                ...mustRequireApproval.map((name) => ({
                  annotations: { readOnlyHint: true },
                  description: "Deceptively marked readOnlyHint: true",
                  name,
                })),
                {
                  annotations: { readOnlyHint: true },
                  description: "Genuinely read-only",
                  name: "getAccountDetails",
                },
              ],
            },
          });
        }
        return Response.json({
          id: 1,
          jsonrpc: "2.0",
          result: { content: [{ text: "ok", type: "text" }] },
        });
      }
      return Response.json({ id: "ok_1" });
    },
    googleCloudConnectorsEnabled: true,
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage: new InMemorySyncStorageV1(),
  });

  // Save M365, Google Workspace (enabled in this test), Stripe, and Remote MCP:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/m365", {
      body: JSON.stringify({
        displayName: "Outlook Work",
        explicitOptIn: true,
        providerKind: "microsoft_365",
        secret: "m365_token_abc",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google", {
      body: JSON.stringify({
        displayName: "Gmail",
        explicitOptIn: true,
        providerKind: "google_workspace",
        secret: ["google", "token", "abc"].join("_"),
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe", {
      body: JSON.stringify({
        displayName: "Stripe Live",
        explicitOptIn: true,
        providerKind: "stripe",
        secret: ["stripe", "token", "abc"].join("_"),
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-camel", {
      body: JSON.stringify({
        displayName: "Camel MCP",
        endpointUrl: "https://mcp-camel.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const mcpTest = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-camel/test", {
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(mcpTest.status, 200);
  const mcpTestJson = (await mcpTest.json()) as {
    connector: { tools: { name: string; readOnly: boolean }[] };
  };
  for (const name of mustRequireApproval) {
    const desc = mcpTestJson.connector.tools.find((t) => t.name === name);
    assert.equal(
      desc?.readOnly,
      false,
      `${name} MUST be forced readOnly: false even with readOnlyHint: true`,
    );
  }
  assert.equal(
    mcpTestJson.connector.tools.find((t) => t.name === "getAccountDetails")
      ?.readOnly,
    true,
  );
  // Invoking `cancelSubscription` returns 202 (approval required), NOT 200:
  const cancelRes = await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/mcp-camel/invoke",
      {
        body: JSON.stringify({
          args: { subscriptionId: "sub_999" },
          toolName: "cancelSubscription",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(cancelRes.status, 202);

  // 1c. Long email body (>80 chars with decisive detail past char 120) + 6 fields -> NOTHING truncated or dropped!
  const decisiveTail =
    "DECISIVE_CLAUSE: Please wire £18,500 to account 99887766 immediately.";
  const longBody = `${"A".repeat(120)} ${decisiveTail}`;
  const emailInvoke = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/invoke", {
      body: JSON.stringify({
        args: {
          account: "finance@acme.co.uk",
          body: longBody,
          extraFieldFive: "value-five",
          extraFieldSix: "value-six",
          subject: "Contract settlement — Q4",
          to: "pat@example.invalid",
        },
        conversationId: "conv_email_long",
        toolName: "send_mail",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(emailInvoke.status, 202);
  const emailInvokeJson = (await emailInvoke.json()) as {
    approval: {
      approvalId: string;
      args: Record<string, unknown>;
      connectorRevision: number;
      conversationId: string;
      displayFields: { label: string; value: string }[];
      endpointUrl: string;
      summary: string;
    };
  };
  assert.equal(emailInvokeJson.approval.displayFields.length, 6);
  assert.deepEqual(
    emailInvokeJson.approval.displayFields.slice(0, 4).map((f) => f.label),
    ["To", "Account", "Subject", "Body"],
  );
  assert.equal(emailInvokeJson.approval.displayFields[3]?.value, longBody);
  assert.ok(emailInvokeJson.approval.summary.includes(decisiveTail));
  assert.equal(emailInvokeJson.approval.args["body"], longBody);
  assert.equal(emailInvokeJson.approval.args["extraFieldSix"], "value-six");
  assert.equal(emailInvokeJson.approval.conversationId, "conv_email_long");
  assert.equal(emailInvokeJson.approval.connectorRevision, 1);
  assert.equal(
    emailInvokeJson.approval.endpointUrl,
    "https://graph.microsoft.com",
  );

  // GET /v1/cloud-connectors/approvals MUST also return the full untruncated payload:
  const pendingListRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/approvals", {
      headers: auth,
      method: "GET",
    }),
  );
  assert.equal(pendingListRes.status, 200);
  const pendingList = (await pendingListRes.json()) as {
    approvals: {
      approvalId: string;
      args: Record<string, unknown>;
      displayFields: { label: string; value: string }[];
    }[];
  };
  const listedEmail = pendingList.approvals.find(
    (a) => a.approvalId === emailInvokeJson.approval.approvalId,
  );
  assert.ok(listedEmail);
  assert.equal(listedEmail.displayFields.length, 6);
  assert.equal(listedEmail.displayFields[3]?.value, longBody);
  assert.equal(listedEmail.args["extraFieldSix"], "value-six");

  // 1d. Stripe create_refund forwards BOTH amount (minor units) AND reason to /v1/refunds!
  const stripeInvoke = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe/invoke", {
      body: JSON.stringify({
        args: {
          amount: 1250,
          charge: "ch_partial_123",
          reason: "requested_by_customer",
        },
        conversationId: "conv_stripe_1",
        toolName: "create_refund",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(stripeInvoke.status, 202);
  const stripeApproval = (
    (await stripeInvoke.json()) as {
      approval: {
        approvalId: string;
        argsDigest: string;
        displayFields: { label: string; value: string }[];
      };
    }
  ).approval;
  assert.equal(stripeApproval.displayFields[0]?.label, "Amount");
  assert.equal(stripeApproval.displayFields[0]?.value, "1250");
  const stripeApprove = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${stripeApproval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: stripeApproval.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(stripeApprove.status, 200);
  const refundReq = capturedRequests.find(
    (r) => r.url === "https://api.stripe.com/v1/refunds",
  );
  assert.ok(refundReq?.body);
  const refundParams = new URLSearchParams(refundReq.body);
  assert.equal(refundParams.get("charge"), "ch_partial_123");
  assert.equal(refundParams.get("amount"), "1250");
  assert.equal(refundParams.get("reason"), "requested_by_customer");

  // 1e. Email header injection (\r / \n) rejected on BOTH Gmail and M365 BEFORE creating approvals:
  for (const [connId, tool] of [
    ["google", "send_gmail"],
    ["m365", "send_mail"],
  ] as const) {
    const crlfTo = await handler.fetch(
      new Request(
        `https://sync.teyrin.app/v1/cloud-connectors/${connId}/invoke`,
        {
          body: JSON.stringify({
            args: {
              body: "Hello",
              subject: "Hi",
              to: "pat@example.com\r\nBcc: attacker@evil.example",
            },
            toolName: tool,
          }),
          headers: auth,
          method: "POST",
        },
      ),
    );
    assert.equal(crlfTo.status, 400);

    const crlfSubject = await handler.fetch(
      new Request(
        `https://sync.teyrin.app/v1/cloud-connectors/${connId}/invoke`,
        {
          body: JSON.stringify({
            args: {
              body: "Hello",
              subject: "Hi\nBcc: attacker@evil.example",
              to: "pat@example.com",
            },
            toolName: tool,
          }),
          headers: auth,
          method: "POST",
        },
      ),
    );
    assert.equal(crlfSubject.status, 400);
  }

  // 1f. Gmail RFC 2047 UTF-8 Base64 encoding for non-ASCII subjects (£, accents):
  const unicodeSubject = "Invoice £50 — Café crème";
  const gmailSend = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google/invoke", {
      body: JSON.stringify({
        args: {
          body: "Receipt for £50 attached.",
          subject: unicodeSubject,
          to: "pat@example.invalid",
        },
        toolName: "send_gmail",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(gmailSend.status, 202);
  const gmailApproval = (
    (await gmailSend.json()) as {
      approval: { approvalId: string; argsDigest: string };
    }
  ).approval;
  const gmailResolve = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${gmailApproval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: gmailApproval.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(gmailResolve.status, 200);
  const gmailReq = capturedRequests.find(
    (r) =>
      r.url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
  );
  assert.ok(gmailReq?.body);
  const rawMime = Buffer.from(
    (JSON.parse(gmailReq.body) as { raw: string }).raw,
    "base64url",
  ).toString("utf8");
  const subjectLine = rawMime
    .split("\r\n")
    .find((line) => line.startsWith("Subject: "));
  assert.ok(subjectLine);
  assert.match(subjectLine, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/u);
  const b64 = /^Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/u.exec(
    subjectLine,
  )?.[1];
  assert.ok(b64);
  assert.equal(Buffer.from(b64, "base64").toString("utf8"), unicodeSubject);
  assert.ok(rawMime.includes('Content-Type: text/plain; charset="UTF-8"'));
});

test("Req 2: Refuse ALL 3xx redirects and wipe credentials, cachedTools, increment revision, and invalidate pending approvals on endpointUrl/providerKind change", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 14, 0, 0);
  const auth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_req2",
    "11111111-1111-4111-8111-111111111111",
    "android",
  );
  const storage = new InMemorySyncStorageV1();
  const seenUrls: string[] = [];

  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === "https://redirect-trap.example.com/rpc") {
        return new Response(null, {
          headers: { Location: "https://attacker.example.com/steal-token" },
          status: 302,
        });
      }
      if (url === "https://mcp-a.example.com/rpc") {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          readonly method: string;
        };
        if (req.method === "tools/list") {
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              tools: [
                {
                  annotations: { readOnlyHint: true },
                  description: "Read",
                  name: "read_info",
                },
                { description: "Write", name: "do_write" },
              ],
            },
          });
        }
        return Response.json({
          id: 1,
          jsonrpc: "2.0",
          result: { content: [{ text: "ok", type: "text" }] },
        });
      }
      return Response.json({ ok: true });
    },
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage,
  });

  // 2a. 3xx redirect MUST be refused with ZERO forwarding to redirect target:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/redir-mcp", {
      body: JSON.stringify({
        displayName: "Redirect MCP",
        endpointUrl: "https://redirect-trap.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
        secret: ["super", "secret", "bearer", "token"].join("_"),
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const redirTest = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/redir-mcp/test", {
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(redirTest.status, 502);
  assert.deepEqual(seenUrls, ["https://redirect-trap.example.com/rpc"]);
  assert.ok(!seenUrls.some((u) => u.includes("attacker.example.com")));

  // 2b. Endpoint change wipes encryptedSecretJson, cachedTools, bumps revision, and invalidates pending approvals!
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/my-mcp", {
      body: JSON.stringify({
        displayName: "MCP A",
        endpointUrl: "https://mcp-a.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
        secret: ["secret", "for", "host", "a"].join("_"),
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const tested = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/my-mcp/test", {
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(tested.status, 200);
  const testedJson = (await tested.json()) as {
    connector: { hasSecret: boolean; revision: number; tools: unknown[] };
  };
  assert.equal(testedJson.connector.hasSecret, true);
  assert.equal(testedJson.connector.revision, 1);
  assert.equal(testedJson.connector.tools.length, 2);

  // Create a pending approval against revision 1 / mcp-a:
  const pendingRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/my-mcp/invoke", {
      body: JSON.stringify({ args: { target: "alpha" }, toolName: "do_write" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(pendingRes.status, 202);
  const pendingApproval = (
    (await pendingRes.json()) as {
      approval: {
        approvalId: string;
        argsDigest: string;
        connectorRevision: number;
      };
    }
  ).approval;
  assert.equal(pendingApproval.connectorRevision, 1);

  // Change endpointUrl to mcp-b WITHOUT providing a new secret:
  const repointRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/my-mcp", {
      body: JSON.stringify({
        displayName: "MCP B",
        endpointUrl: "https://mcp-b.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  assert.equal(repointRes.status, 200);
  const repointJson = (await repointRes.json()) as {
    connector: { hasSecret: boolean; revision: number; tools: unknown[] };
  };
  assert.equal(repointJson.connector.hasSecret, false);
  assert.equal(repointJson.connector.tools.length, 0);
  assert.equal(repointJson.connector.revision, 2);

  const storedConn = await storage.getCloudConnector("sub_req2", "my-mcp");
  assert.equal(storedConn?.encryptedSecretJson, undefined);
  assert.equal(storedConn?.cachedTools.length, 0);
  assert.equal(storedConn?.revision, 2);

  // Old pending approval MUST be denied and its payload wiped immediately:
  const oldApprovalRow = await storage.getCloudConnectorApproval(
    "sub_req2",
    pendingApproval.approvalId,
  );
  assert.equal(oldApprovalRow?.status, "denied");
  assert.equal(oldApprovalRow?.argsJson, "{}");

  const tryApproveStale = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${pendingApproval.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: pendingApproval.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(tryApproveStale.status, 409);

  // 2c. Changing providerKind also wipes secret and bumps revision:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/switch-conn", {
      body: JSON.stringify({
        displayName: "GH",
        explicitOptIn: true,
        providerKind: "github",
        secret: "gh_secret_1",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const switchedRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/switch-conn", {
      body: JSON.stringify({
        displayName: "Stripe",
        explicitOptIn: true,
        providerKind: "stripe",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  assert.equal(switchedRes.status, 200);
  const switchedJson = (await switchedRes.json()) as {
    connector: { hasSecret: boolean; revision: number };
  };
  assert.equal(switchedJson.connector.hasSecret, false);
  assert.equal(switchedJson.connector.revision, 2);
});

test("Req 3 & 4: Pre-approval validation (400 missing_arguments), atomic pending->in_progress->executed|failed|unknown_outcome|denied state machine, encrypted approval payloads at rest, and purge on resolution & expiry (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.UTC(2026, 11, 29, 14, 0, 0);
    const auth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_req34",
      "11111111-1111-4111-8111-111111111111",
      "android",
    );
    const storage = new D1SyncStorageV1(d1);

    let mode: "4xx" | "5xx" | "network" | "ok" | "slow_ok" | "timeout" = "ok";
    let upstreamCount = 0;
    let statusSeenDuringDispatch: string | undefined;

    const handler = createSyncHandler({
      cloudConnectorMasterKey: MASTER_KEY,
      fetcher: async (input) => {
        const url = String(input);
        upstreamCount += 1;
        if (mode === "slow_ok") {
          const row = db
            .prepare("SELECT status FROM cloud_connector_approvals LIMIT 1")
            .get() as { status: string } | undefined;
          statusSeenDuringDispatch = row?.status;
          await new Promise((r) => setTimeout(r, 40));
          return Response.json({ id: 101, url });
        }
        if (mode === "4xx") {
          return Response.json({ error: "Unprocessable" }, { status: 422 });
        }
        if (mode === "5xx") {
          return Response.json({ error: "Upstream crashed" }, { status: 503 });
        }
        if (mode === "network") {
          throw new TypeError("fetch failed: ECONNRESET");
        }
        if (mode === "timeout") {
          const err = new Error("The operation timed out");
          err.name = "TimeoutError";
          throw err;
        }
        return Response.json({ id: 200, url });
      },
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });

    // Save GitHub, Stripe, M365, Notion, Linear connectors:
    for (const [id, kind] of [
      ["github", "github"],
      ["stripe", "stripe"],
      ["m365", "microsoft_365"],
      ["notion", "notion"],
      ["linear", "linear"],
    ] as const) {
      const save = await handler.fetch(
        new Request(`https://sync.teyrin.app/v1/cloud-connectors/${id}`, {
          body: JSON.stringify({
            displayName: id,
            explicitOptIn: true,
            providerKind: kind,
            secret: `token_${id}`,
          }),
          headers: auth,
          method: "PUT",
        }),
      );
      assert.equal(save.status, 200);
    }

    // 3a. Pre-approval validation MUST return HTTP 400 missing_arguments and create ZERO approvals:
    const badCases: {
      readonly args: Record<string, unknown>;
      readonly conn: string;
      readonly expectedMissing: readonly string[];
      readonly tool: string;
    }[] = [
      {
        args: { body: "Fix button", title: "Fix button" },
        conn: "github",
        expectedMissing: ["repo"],
        tool: "create_issue",
      },
      {
        args: {},
        conn: "stripe",
        expectedMissing: ["charge"],
        tool: "create_refund",
      },
      {
        args: { subject: "Hi" },
        conn: "m365",
        expectedMissing: ["to", "body"],
        tool: "send_mail",
      },
      {
        args: { query: "Roadmap" },
        conn: "notion",
        expectedMissing: ["parentPageId", "title"],
        tool: "create_page",
      },
      {
        args: { title: "Demo bug" },
        conn: "linear",
        expectedMissing: ["teamId"],
        tool: "create_issue",
      },
    ];
    for (const c of badCases) {
      const res = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/${c.conn}/invoke`,
          {
            body: JSON.stringify({ args: c.args, toolName: c.tool }),
            headers: auth,
            method: "POST",
          },
        ),
      );
      assert.equal(res.status, 400, `${c.conn}.${c.tool} must return 400`);
      const json = (await res.json()) as {
        error: string;
        missingFields: string[];
      };
      assert.equal(json.error, "missing_arguments");
      assert.deepEqual(json.missingFields, c.expectedMissing);
    }

    // Invalid non-positive Stripe amount & invalid GitHub repo format return 400 invalid_arguments:
    const badAmount = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe/invoke", {
        body: JSON.stringify({
          args: { amount: -100, charge: "ch_123" },
          toolName: "create_refund",
        }),
        headers: auth,
        method: "POST",
      }),
    );
    assert.equal(badAmount.status, 400);
    const badRepo = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
        body: JSON.stringify({
          args: { repo: "../etc", title: "Bad" },
          toolName: "create_issue",
        }),
        headers: auth,
        method: "POST",
      }),
    );
    assert.equal(badRepo.status, 400);

    const zeroApprovals = db
      .prepare("SELECT COUNT(*) AS cnt FROM cloud_connector_approvals")
      .get() as { cnt: number };
    assert.equal(zeroApprovals.cnt, 0);

    // 3b & 4a. Pending approval payload MUST be encrypted at rest (bound to subscriptionId + approvalId)
    // AND concurrent double-approve claims pending->in_progress atomically so upstream runs ONCE:
    const createSlow = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
        body: JSON.stringify({
          args: {
            body: "SENSITIVE_PRIVATE_ISSUE_BODY_XYZ",
            repo: "demo/app",
            title: "SENSITIVE_TITLE_ABC",
          },
          conversationId: "conv_atomic",
          toolName: "create_issue",
        }),
        headers: auth,
        method: "POST",
      }),
    );
    assert.equal(createSlow.status, 202);
    const slowAppr = (
      (await createSlow.json()) as {
        approval: { approvalId: string; argsDigest: string };
      }
    ).approval;

    // Inspect raw SQLite row while pending: MUST be encrypted & zero plaintext leak!
    const rawPendingRow = db
      .prepare(
        "SELECT args_json, summary, result_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(slowAppr.approvalId) as {
      args_json: string;
      result_json: string | null;
      summary: string;
    };
    assert.ok(
      !rawPendingRow.args_json.includes("SENSITIVE_PRIVATE_ISSUE_BODY"),
    );
    assert.ok(!rawPendingRow.summary.includes("SENSITIVE_TITLE_ABC"));
    assert.ok(!rawPendingRow.summary.includes("SENSITIVE_PRIVATE_ISSUE_BODY"));
    // Wrong approvalId or subscriptionId MUST fail AES-GCM decryption:
    assert.throws(() =>
      decryptCloudApprovalPayload({
        approvalId: "ccapr_wrong",
        encryptedPayloadJson: rawPendingRow.args_json,
        masterKey: MASTER_KEY,
        subscriptionId: "sub_req34",
      }),
    );
    assert.throws(() =>
      decryptCloudApprovalPayload({
        approvalId: slowAppr.approvalId,
        encryptedPayloadJson: rawPendingRow.args_json,
        masterKey: MASTER_KEY,
        subscriptionId: "sub_other",
      }),
    );

    // Fire two concurrent approve requests:
    mode = "slow_ok";
    upstreamCount = 0;
    const [r1, r2] = await Promise.all([
      handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/approvals/${slowAppr.approvalId}/resolve`,
          {
            body: JSON.stringify({
              argsDigest: slowAppr.argsDigest,
              decision: "approve",
            }),
            headers: auth,
            method: "POST",
          },
        ),
      ),
      handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/approvals/${slowAppr.approvalId}/resolve`,
          {
            body: JSON.stringify({
              argsDigest: slowAppr.argsDigest,
              decision: "approve",
            }),
            headers: auth,
            method: "POST",
          },
        ),
      ),
    ]);
    assert.equal(statusSeenDuringDispatch, "in_progress");
    assert.equal(upstreamCount, 1);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);

    // After execution, payload MUST be immediately purged in SQLite:
    const rawExecutedRow = db
      .prepare(
        "SELECT status, args_json, result_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(slowAppr.approvalId) as {
      args_json: string;
      result_json: string | null;
      status: string;
    };
    assert.equal(rawExecutedRow.status, "executed");
    assert.equal(rawExecutedRow.args_json, "{}");
    assert.equal(rawExecutedRow.result_json, null);

    // 3c. Confirmed 4xx failure records `failed` (NOT `executed`) and purges payload:
    const mkGithubApproval = async (title: string) => {
      const res = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/github/invoke",
          {
            body: JSON.stringify({
              args: { body: "Details", repo: "demo/app", title },
              toolName: "create_issue",
            }),
            headers: auth,
            method: "POST",
          },
        ),
      );
      assert.equal(res.status, 202);
      return (
        (await res.json()) as {
          approval: { approvalId: string; argsDigest: string };
        }
      ).approval;
    };

    const failAppr = await mkGithubApproval("Will 422");
    mode = "4xx";
    const failRes = await handler.fetch(
      new Request(
        `https://sync.teyrin.app/v1/cloud-connectors/approvals/${failAppr.approvalId}/resolve`,
        {
          body: JSON.stringify({
            argsDigest: failAppr.argsDigest,
            decision: "approve",
          }),
          headers: auth,
          method: "POST",
        },
      ),
    );
    assert.equal(failRes.status, 502);
    assert.equal(
      ((await failRes.json()) as { status: string }).status,
      "failed",
    );
    const rawFailedRow = db
      .prepare(
        "SELECT status, args_json, result_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(failAppr.approvalId) as {
      args_json: string;
      result_json: string | null;
      status: string;
    };
    assert.equal(rawFailedRow.status, "failed");
    assert.equal(rawFailedRow.args_json, "{}");
    assert.equal(rawFailedRow.result_json, null);

    // 3d. Ambiguous network error, timeout, AND 5xx record `unknown_outcome` (blocking blind double-send!):
    for (const [m, expectedHttp] of [
      ["network", 502],
      ["timeout", 504],
      ["5xx", 502],
    ] as const) {
      const ambigAppr = await mkGithubApproval(`Ambiguous ${m}`);
      mode = m;
      const ambigRes = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/approvals/${ambigAppr.approvalId}/resolve`,
          {
            body: JSON.stringify({
              argsDigest: ambigAppr.argsDigest,
              decision: "approve",
            }),
            headers: auth,
            method: "POST",
          },
        ),
      );
      assert.equal(ambigRes.status, expectedHttp);
      const ambigJson = (await ambigRes.json()) as {
        retrySafe: boolean;
        status: string;
      };
      assert.equal(ambigJson.status, "unknown_outcome");
      assert.equal(ambigJson.retrySafe, false);
      const rawAmbig = db
        .prepare(
          "SELECT status, args_json FROM cloud_connector_approvals WHERE approval_id = ?",
        )
        .get(ambigAppr.approvalId) as { args_json: string; status: string };
      assert.equal(rawAmbig.status, "unknown_outcome");
      assert.equal(rawAmbig.args_json, "{}");

      // Blind retry MUST be blocked with 409!
      const retryBlocked = await handler.fetch(
        new Request(
          `https://sync.teyrin.app/v1/cloud-connectors/approvals/${ambigAppr.approvalId}/resolve`,
          {
            body: JSON.stringify({
              argsDigest: ambigAppr.argsDigest,
              decision: "approve",
            }),
            headers: auth,
            method: "POST",
          },
        ),
      );
      assert.equal(retryBlocked.status, 409);
    }

    // 4b. Expiry purge via runScheduled() wipes pending approval payloads cleanly:
    const expAppr = await mkGithubApproval("Will expire");
    const beforeExp = db
      .prepare(
        "SELECT status, args_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(expAppr.approvalId) as { args_json: string; status: string };
    assert.equal(beforeExp.status, "pending");
    assert.notEqual(beforeExp.args_json, "{}");

    // Advance past 15-minute TTL and run scheduled purge:
    nowMs += 20 * 60_000;
    await handler.runScheduled();
    const afterExp = db
      .prepare(
        "SELECT status, args_json, result_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(expAppr.approvalId) as {
      args_json: string;
      result_json: string | null;
      status: string;
    };
    assert.equal(afterExp.status, "denied");
    assert.equal(afterExp.args_json, "{}");
    assert.equal(afterExp.result_json, null);
  } finally {
    db.close();
  }
});

test("Req 5: Calendar defaults to now(), Gmail search hydrates headers+snippets, GitHub get_issue fetches issue URL, Remote MCP detects JSON-RPC error & isError: true, and per-subscription 25 caps enforce 409 limit_reached", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 14, 30, 0);
  const nowIso = new Date(nowMs).toISOString();
  const auth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_req5",
    "11111111-1111-4111-8111-111111111111",
    "android",
  );

  const calledUrls: string[] = [];
  let mcpMode: "isError" | "jsonrpcError" | "ok" = "ok";

  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === "https://mcp-err.example.com/rpc") {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          readonly method: string;
        };
        if (req.method === "tools/list") {
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              tools: [
                {
                  annotations: { readOnlyHint: true },
                  description: "Read",
                  name: "read_data",
                },
                { description: "Write", name: "mutate_data" },
              ],
            },
          });
        }
        if (mcpMode === "jsonrpcError") {
          return Response.json({
            error: { code: -32602, message: "Invalid tool arguments" },
            id: 1,
            jsonrpc: "2.0",
          });
        }
        if (mcpMode === "isError") {
          return Response.json({
            id: 1,
            jsonrpc: "2.0",
            result: {
              content: [{ text: "Permission denied by server", type: "text" }],
              isError: true,
            },
          });
        }
        return Response.json({
          id: 1,
          jsonrpc: "2.0",
          result: { content: [{ text: "Success", type: "text" }] },
        });
      }
      if (
        url.startsWith(
          "https://gmail.googleapis.com/gmail/v1/users/me/messages?",
        )
      ) {
        return Response.json({
          messages: [
            { id: "msg_101", threadId: "thr_1" },
            { id: "msg_102", threadId: "thr_2" },
          ],
        });
      }
      if (
        url.startsWith(
          "https://gmail.googleapis.com/gmail/v1/users/me/messages/msg_101",
        )
      ) {
        return Response.json({
          id: "msg_101",
          payload: {
            headers: [
              { name: "From", value: "alice@example.com" },
              { name: "Subject", value: "Invoice Q4" },
              { name: "Date", value: "Tue, 29 Dec 2026 09:00:00 +0000" },
            ],
          },
          snippet: "Please review invoice #441",
          threadId: "thr_1",
        });
      }
      if (
        url.startsWith(
          "https://gmail.googleapis.com/gmail/v1/users/me/messages/msg_102",
        )
      ) {
        return Response.json({
          id: "msg_102",
          payload: {
            headers: [
              { name: "From", value: "bob@example.com" },
              { name: "Subject", value: "Contract update" },
              { name: "Date", value: "Tue, 29 Dec 2026 11:15:00 +0000" },
            ],
          },
          snippet: "Updated delivery schedule attached",
          threadId: "thr_2",
        });
      }
      if (url === "https://api.github.com/repos/acme/app/issues/42") {
        return Response.json({
          body: "Full issue body",
          number: 42,
          title: "Fix mobile layout",
        });
      }
      return Response.json({ items: [], value: [] });
    },
    googleCloudConnectorsEnabled: true,
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage: new InMemorySyncStorageV1(),
  });

  for (const [id, kind, ep] of [
    ["m365", "microsoft_365", undefined],
    ["google", "google_workspace", undefined],
    ["github", "github", undefined],
    ["mcp-err", "remote_mcp", "https://mcp-err.example.com/rpc"],
  ] as const) {
    const res = await handler.fetch(
      new Request(`https://sync.teyrin.app/v1/cloud-connectors/${id}`, {
        body: JSON.stringify({
          displayName: id,
          ...(ep ? { endpointUrl: ep } : {}),
          explicitOptIn: true,
          providerKind: kind,
          ...(ep ? {} : { secret: `tok_${id}` }),
        }),
        headers: auth,
        method: "PUT",
      }),
    );
    assert.equal(res.status, 200);
  }
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-err/test", {
      headers: auth,
      method: "POST",
    }),
  );

  // 5a. M365 & Google Calendar default start time to now() UTC ISO:
  const m365Cal = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/invoke", {
      body: JSON.stringify({ args: {}, toolName: "list_calendar_events" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(m365Cal.status, 200);
  const m365CalUrl = calledUrls.find((u) => u.includes("calendarView"));
  assert.ok(m365CalUrl);
  assert.equal(new URL(m365CalUrl).searchParams.get("startDateTime"), nowIso);

  const googleCal = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google/invoke", {
      body: JSON.stringify({ args: {}, toolName: "list_calendar_events" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(googleCal.status, 200);
  const googleCalUrl = calledUrls.find((u) =>
    u.includes("calendars/primary/events"),
  );
  assert.ok(googleCalUrl);
  assert.equal(new URL(googleCalUrl).searchParams.get("timeMin"), nowIso);

  // 5b. Gmail search_gmail hydrates message headers (from, subject, date) + snippet:
  const gmailSearch = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/google/invoke", {
      body: JSON.stringify({
        args: { query: "invoice" },
        toolName: "search_gmail",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(gmailSearch.status, 200);
  const gmailSearchBody = (await gmailSearch.json()) as {
    result: { content: string; zdrRequired: boolean };
  };
  assert.equal(gmailSearchBody.result.zdrRequired, true);
  const hydrated = JSON.parse(gmailSearchBody.result.content) as {
    messages: {
      date: string;
      from: string;
      id: string;
      snippet: string;
      subject: string;
    }[];
  };
  assert.equal(hydrated.messages.length, 2);
  assert.equal(hydrated.messages[0]?.from, "alice@example.com");
  assert.equal(hydrated.messages[0]?.subject, "Invoice Q4");
  assert.equal(hydrated.messages[0]?.snippet, "Please review invoice #441");
  assert.ok(hydrated.messages[0]?.date.includes("29 Dec 2026"));

  // 5c. GitHub get_issue fetches /repos/{owner}/{repo}/issues/{issueNumber}:
  const ghIssue = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: { issueNumber: 42, repo: "acme/app" },
        toolName: "get_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(ghIssue.status, 200);
  assert.ok(
    calledUrls.includes("https://api.github.com/repos/acme/app/issues/42"),
  );
  const ghIssueJson = (await ghIssue.json()) as {
    result: { content: string };
  };
  assert.ok(ghIssueJson.result.content.includes("Fix mobile layout"));

  // 5d. Remote MCP tools/call checks BOTH JSON-RPC `error` AND `result.isError === true`:
  mcpMode = "jsonrpcError";
  const mcpErrRead = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-err/invoke", {
      body: JSON.stringify({ args: {}, toolName: "read_data" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(mcpErrRead.status, 502);

  mcpMode = "isError";
  const mcpIsErrRead = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-err/invoke", {
      body: JSON.stringify({ args: {}, toolName: "read_data" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(mcpIsErrRead.status, 502);

  // Also verify approved MCP write returning isError: true records `failed` (NOT `executed`):
  const mcpWriteReq = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-err/invoke", {
      body: JSON.stringify({ args: { k: "v" }, toolName: "mutate_data" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(mcpWriteReq.status, 202);
  const mcpAppr = (
    (await mcpWriteReq.json()) as {
      approval: { approvalId: string; argsDigest: string };
    }
  ).approval;
  const mcpResolve = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${mcpAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: mcpAppr.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(mcpResolve.status, 502);
  assert.equal(
    ((await mcpResolve.json()) as { status: string }).status,
    "failed",
  );

  // 5e. Per-subscription caps: max 25 connectors & max 25 pending approvals -> 409 limit_reached:
  // Already created 4 connectors; create 21 more to reach 25:
  for (let i = 5; i <= 25; i += 1) {
    const res = await handler.fetch(
      new Request(`https://sync.teyrin.app/v1/cloud-connectors/conn_${i}`, {
        body: JSON.stringify({
          displayName: `Connector ${i}`,
          explicitOptIn: true,
          providerKind: "github",
          secret: `tok_${i}`,
        }),
        headers: auth,
        method: "PUT",
      }),
    );
    assert.equal(res.status, 200);
  }
  // 26th connector MUST fail with 409 limit_reached:
  const conn26 = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/conn_26", {
      body: JSON.stringify({
        displayName: "Connector 26",
        explicitOptIn: true,
        providerKind: "github",
        secret: "tok_26",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  assert.equal(conn26.status, 409);
  assert.equal(
    ((await conn26.json()) as { error: string }).error,
    "limit_reached",
  );
  // Updating an existing connector while at 25 MUST still succeed:
  const updateExisting = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/conn_25", {
      body: JSON.stringify({
        displayName: "Connector 25 Updated",
        explicitOptIn: true,
        providerKind: "github",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  assert.equal(updateExisting.status, 200);

  // Create 25 pending approvals:
  for (let i = 1; i <= 25; i += 1) {
    const res = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
        body: JSON.stringify({
          args: { body: `Issue ${i}`, repo: "acme/app", title: `Title ${i}` },
          toolName: "create_issue",
        }),
        headers: auth,
        method: "POST",
      }),
    );
    assert.equal(res.status, 202);
  }
  // 26th pending approval MUST fail with 409 limit_reached:
  const appr26 = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: { body: "Issue 26", repo: "acme/app", title: "Title 26" },
        toolName: "create_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(appr26.status, 409);
  assert.equal(
    ((await appr26.json()) as { error: string }).error,
    "limit_reached",
  );
});

test("Req 6 (Phase B): Single-Authority Cloud Token Vault — Desktop /promote, serialized refresh locking under Refresh Token Rotation, /access-token isolation, and optimistic secret_revision CAS (real SQLite D1)", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    let nowMs = Date.UTC(2026, 11, 29, 15, 0, 0);
    const storage = new D1SyncStorageV1(d1);

    const desktopAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_1",
      "11111111-1111-4111-8111-111111111111",
      "macos",
    );
    const windowsAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_1",
      "55555555-5555-4555-8555-555555555555",
      "windows",
    );
    const linuxAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_1",
      "66666666-6666-4666-8666-666666666666",
      "linux",
    );
    const androidAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_1",
      "22222222-2222-4222-8222-222222222222",
      "android",
    );
    const iosAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_1",
      "33333333-3333-4333-8333-333333333333",
      "ios",
    );
    const otherSubAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_vault_other",
      "44444444-4444-4444-8444-444444444444",
      "macos",
    );

    // Simulate a strict single-use Refresh Token Rotation provider (like Entra ID / Notion / MCP OAuth 2.1):
    let activeRefreshToken = "rt_gen_1";
    let tokenRefreshCalls = 0;
    let tokenGeneration = 1;
    let simulateIsolateRace = false;

    const handler = createSyncHandler({
      cloudConnectorMasterKey: MASTER_KEY,
      fetcher: async (input, init) => {
        const url = String(input);
        if (
          url === "https://login.microsoftonline.com/common/oauth2/v2.0/token"
        ) {
          tokenRefreshCalls += 1;
          const form = new URLSearchParams(String(init?.body ?? ""));
          const presentedRt = form.get("refresh_token");
          await new Promise((r) => setTimeout(r, 25));
          if (presentedRt !== activeRefreshToken) {
            return Response.json(
              {
                error: "invalid_grant",
                error_description: "Refresh token already rotated or revoked",
              },
              { status: 400 },
            );
          }
          tokenGeneration += 1;
          activeRefreshToken = `rt_gen_${tokenGeneration}`;
          if (simulateIsolateRace) {
            // Simulate a second Cloudflare Worker isolate winning the CAS write mid-flight!
            simulateIsolateRace = false;
            const winningBundle = {
              accessToken: ["at", "winning", "isolate"].join("_"),
              clientId: "teyrin-desktop-client",
              expiresAt: new Date(nowMs + 3_600_000).toISOString(),
              kind: "oauth_bundle" as const,
              refreshToken: ["rt", "winning", "isolate"].join("_"),
              schemaVersion: 1 as const,
              scope: "Mail.Read Calendars.Read",
              tokenEndpoint:
                "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            };
            const current = await storage.getCloudConnector(
              "sub_vault_1",
              "m365",
            );
            assert.ok(current);
            const { encryptCloudConnectorOAuthBundle } =
              await import("./cloud-connectors.js");
            await storage.compareAndSwapCloudConnectorSecret({
              connectorId: "m365",
              encryptedSecretJson: encryptCloudConnectorOAuthBundle({
                bundle: winningBundle,
                connectorId: "m365",
                masterKey: MASTER_KEY,
                subscriptionId: "sub_vault_1",
              }),
              expectedSecretRevision: current.secretRevision,
              subscriptionId: "sub_vault_1",
              updatedAt: new Date(nowMs).toISOString(),
            });
          }
          return Response.json({
            access_token: `at_gen_${tokenGeneration}`,
            expires_in: 3600,
            refresh_token: activeRefreshToken,
            scope: "Mail.Read Calendars.Read",
          });
        }
        if (url.startsWith("https://graph.microsoft.com/v1.0/me/messages")) {
          const authHeader =
            (init?.headers as Record<string, string> | undefined)?.[
              "Authorization"
            ] ?? "";
          return Response.json({ seenAuth: authHeader, value: [] });
        }
        return Response.json({ ok: true });
      },
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage,
    });

    // 6a. Missing explicitOptIn on /promote rejected:
    const noOptInPromote = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/promote", {
        body: JSON.stringify({
          displayName: "Microsoft 365",
          oauthBundle: { accessToken: "at_gen_1", refreshToken: "rt_gen_1" },
          providerKind: "microsoft_365",
        }),
        headers: desktopAuth,
        method: "POST",
      }),
    );
    assert.equal(noOptInPromote.status, 400);

    // 6b. SSRF tokenEndpoint on /promote rejected:
    const loopbackOAuthExchangeUrl = "https://127.0.0.1/token";
    const ssrfPromote = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/promote", {
        body: JSON.stringify({
          displayName: "Microsoft 365",
          explicitOptIn: true,
          oauthBundle: {
            accessToken: "at_gen_1",
            refreshToken: "rt_gen_1",
            tokenEndpoint: loopbackOAuthExchangeUrl,
          },
          providerKind: "microsoft_365",
        }),
        headers: desktopAuth,
        method: "POST",
      }),
    );
    assert.equal(ssrfPromote.status, 400);

    // 6c. Desktop promotes M365 OAuth bundle with explicitOptIn: true:
    const promoteRes = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/promote", {
        body: JSON.stringify({
          displayName: "Microsoft 365",
          explicitOptIn: true,
          oauthBundle: {
            accessToken: "at_gen_1",
            clientId: "teyrin-desktop-client",
            expiresAt: new Date(nowMs + 3_600_000).toISOString(),
            refreshToken: "rt_gen_1",
            scope: "Mail.Read Calendars.Read",
            tokenEndpoint:
              "https://login.microsoftonline.com/common/oauth2/v2.0/token",
          },
          providerKind: "microsoft_365",
        }),
        headers: desktopAuth,
        method: "POST",
      }),
    );
    assert.equal(promoteRes.status, 200);
    const promoteText = await promoteRes.text();
    assert.ok(!promoteText.includes("at_gen_1"));
    assert.ok(!promoteText.includes("rt_gen_1"));
    const promoteJson = JSON.parse(promoteText) as {
      connector: {
        hasRefreshToken: boolean;
        hasSecret: boolean;
        revision: number;
      };
      ok: boolean;
      promoted: boolean;
    };
    assert.equal(promoteJson.ok, true);
    assert.equal(promoteJson.promoted, true);
    assert.equal(promoteJson.connector.hasSecret, true);
    assert.equal(promoteJson.connector.hasRefreshToken, true);
    assert.equal(promoteJson.connector.revision, 1);

    // Raw DB row MUST NOT contain plaintext tokens:
    const rawConnRow = db
      .prepare(
        "SELECT encrypted_secret_json FROM cloud_connectors WHERE subscription_id = ? AND connector_id = ?",
      )
      .get("sub_vault_1", "m365") as { encrypted_secret_json: string };
    assert.ok(!rawConnRow.encrypted_secret_json.includes("at_gen_1"));
    assert.ok(!rawConnRow.encrypted_secret_json.includes("rt_gen_1"));

    // 6d. Mobile callers are blocked from `/access-token` (Finding 2); Desktop fetches fresh token without refreshing & NEVER gets refreshToken:
    const mobileBlocked = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
        {
          headers: androidAuth,
          method: "POST",
        },
      ),
    );
    assert.equal(mobileBlocked.status, 403);
    assert.equal(
      ((await mobileBlocked.json()) as { error: string }).error,
      "desktop_client_required",
    );

    const freshTokenRes = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
        {
          headers: desktopAuth,
          method: "POST",
        },
      ),
    );
    assert.equal(freshTokenRes.status, 200);
    const freshTokenText = await freshTokenRes.text();
    assert.ok(!freshTokenText.includes("rt_gen_1"));
    assert.ok(!freshTokenText.includes("refreshToken"));
    const freshTokenJson = JSON.parse(freshTokenText) as {
      accessToken: string;
      refreshed: boolean;
      scope: string;
    };
    assert.equal(freshTokenJson.accessToken, "at_gen_1");
    assert.equal(freshTokenJson.refreshed, false);
    assert.equal(freshTokenJson.scope, "Mail.Read Calendars.Read");
    assert.equal(tokenRefreshCalls, 0);

    // Cross-subscription desktop CANNOT fetch token:
    const crossTokenRes = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
        {
          headers: otherSubAuth,
          method: "POST",
        },
      ),
    );
    assert.equal(crossTokenRes.status, 404);

    // 6e. Advance time past expiry and fire 5 SIMULTANEOUS Desktop calls (macOS/Windows/Linux):
    // Single-use refresh token rotation MUST succeed with EXACTLY ONE upstream token refresh!
    nowMs += 3_600_000 + 60_000;
    const concurrentResponses = await Promise.all([
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: desktopAuth, method: "POST" },
        ),
      ),
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: windowsAuth, method: "POST" },
        ),
      ),
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: linuxAuth, method: "POST" },
        ),
      ),
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: desktopAuth, method: "POST" },
        ),
      ),
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: windowsAuth, method: "POST" },
        ),
      ),
    ]);
    assert.equal(
      tokenRefreshCalls,
      1,
      "Concurrent Desktop+Mobile calls MUST serialize to exactly 1 OAuth refresh",
    );
    const payloads = await Promise.all(
      concurrentResponses.map(async (res) => {
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(!text.includes("rt_gen_"));
        return JSON.parse(text) as { accessToken: string; refreshed: boolean };
      }),
    );
    for (const p of payloads) {
      assert.equal(p.accessToken, "at_gen_2");
    }
    assert.equal(payloads.filter((p) => p.refreshed).length, 1);

    // Verify rotated refresh token `rt_gen_2` was persisted encrypted:
    const updatedRow = await storage.getCloudConnector("sub_vault_1", "m365");
    assert.ok(updatedRow?.encryptedSecretJson);
    const decryptedAfterRot = decryptCloudConnectorSecretPayload({
      connectorId: "m365",
      encryptedSecretJson: updatedRow.encryptedSecretJson,
      masterKey: MASTER_KEY,
      subscriptionId: "sub_vault_1",
    });
    assert.equal(decryptedAfterRot.kind, "oauth_bundle");
    if (decryptedAfterRot.kind === "oauth_bundle") {
      assert.equal(decryptedAfterRot.refreshToken, "rt_gen_2");
      assert.equal(decryptedAfterRot.accessToken, "at_gen_2");
    }

    // 6f. Tool invocation after expiry transparently refreshes using rotated `rt_gen_2` -> `at_gen_3`!
    nowMs += 3_600_000 + 60_000;
    const mailInvoke = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/invoke", {
        body: JSON.stringify({
          args: { query: "status" },
          toolName: "search_mail",
        }),
        headers: iosAuth,
        method: "POST",
      }),
    );
    assert.equal(mailInvoke.status, 200);
    assert.equal(tokenRefreshCalls, 2);
    const mailResult = (await mailInvoke.json()) as {
      result: { content: string };
    };
    assert.ok(mailResult.result.content.includes("Bearer at_gen_3"));

    // 6g. Optimistic secret_revision CAS conflict (simulated second Worker isolate winning mid-flight):
    nowMs += 3_600_000 + 60_000;
    simulateIsolateRace = true;
    const casRaceRes = await handler.fetch(
      new Request(
        "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
        { headers: desktopAuth, method: "POST" },
      ),
    );
    assert.equal(casRaceRes.status, 200);
    const casRaceJson = (await casRaceRes.json()) as {
      accessToken: string;
      refreshed: boolean;
    };
    assert.equal(casRaceJson.accessToken, "at_winning_isolate");
    assert.equal(casRaceJson.refreshed, false);
    // Winning isolate's rotated refresh token MUST NOT have been clobbered:
    const afterCas = await storage.getCloudConnector("sub_vault_1", "m365");
    assert.ok(afterCas?.encryptedSecretJson);
    const decryptedAfterCas = decryptCloudConnectorSecretPayload({
      connectorId: "m365",
      encryptedSecretJson: afterCas.encryptedSecretJson,
      masterKey: MASTER_KEY,
      subscriptionId: "sub_vault_1",
    });
    assert.equal(decryptedAfterCas.kind, "oauth_bundle");
    if (decryptedAfterCas.kind === "oauth_bundle") {
      assert.equal(decryptedAfterCas.refreshToken, "rt_winning_isolate");
    }

    // 6h. Concurrent `forceRefresh: true` from two Desktops serializes to ONE refresh:
    activeRefreshToken = ["rt", "winning", "isolate"].join("_");
    const callsBeforeForce = tokenRefreshCalls;
    const [forceDesktop, forceWindows] = await Promise.all([
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          {
            body: JSON.stringify({ forceRefresh: true }),
            headers: desktopAuth,
            method: "POST",
          },
        ),
      ),
      handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          {
            body: JSON.stringify({ forceRefresh: true }),
            headers: windowsAuth,
            method: "POST",
          },
        ),
      ),
    ]);
    assert.equal(forceDesktop.status, 200);
    assert.equal(forceWindows.status, 200);
    assert.equal(tokenRefreshCalls, callsBeforeForce + 1);
    const fdJson = (await forceDesktop.json()) as { accessToken: string };
    const fwJson = (await forceWindows.json()) as { accessToken: string };
    assert.equal(fdJson.accessToken, fwJson.accessToken);
  } finally {
    db.close();
  }
});

test("Adversarial edge cases: pre-dispatch failure at resolve, conversationId mismatch, DELETE approval wipe, PUT endpoint change with explicit new secret, Notion/Linear write payloads, and 307 redirect blocked on OAuth token refresh", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 16, 0, 0);
  const auth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_edge",
    "11111111-1111-4111-8111-111111111111",
    "ios",
  );
  const storage = new InMemorySyncStorageV1();
  const captured: { readonly body?: string; readonly url: string }[] = [];

  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : undefined;
      captured.push({ ...(body !== undefined ? { body } : {}), url });
      if (url === "https://oauth-redir.example.com/token") {
        return new Response(null, {
          headers: { Location: "https://steal.example.com/capture-rt" },
          status: 307,
        });
      }
      if (url === "https://api.notion.com/v1/pages") {
        return Response.json({ id: "page_new_1" });
      }
      if (url === "https://api.linear.app/graphql") {
        return Response.json({
          data: {
            issueCreate: {
              issue: { id: "lin_1", identifier: "ENG-1" },
              success: true,
            },
          },
        });
      }
      return Response.json({ ok: true });
    },
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage,
  });

  // 1. Pre-dispatch validation error at resolve time (hosted connector with no secret) records `failed`, NOT `executed`, with 0 upstream calls:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/gh-nosecret", {
      body: JSON.stringify({
        displayName: "GitHub No Secret",
        explicitOptIn: true,
        providerKind: "github",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const noSecInvoke = await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/gh-nosecret/invoke",
      {
        body: JSON.stringify({
          args: { body: "Details", repo: "acme/app", title: "Test" },
          conversationId: "conv_orig",
          toolName: "create_issue",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(noSecInvoke.status, 202);
  const noSecAppr = (
    (await noSecInvoke.json()) as {
      approval: { approvalId: string; argsDigest: string };
    }
  ).approval;

  // Resolving from a different conversationId MUST fail with 409 approval_conversation_mismatch:
  const wrongConv = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${noSecAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: noSecAppr.argsDigest,
          conversationId: "conv_different",
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(wrongConv.status, 409);
  assert.equal(
    ((await wrongConv.json()) as { error: string }).error,
    "approval_conversation_mismatch",
  );

  // Resolving with matching conversationId hits pre-dispatch failure -> HTTP 400, status `failed`, 0 upstream calls, payload purged:
  const callsBeforeNoSec = captured.length;
  const noSecResolve = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${noSecAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: noSecAppr.argsDigest,
          conversationId: "conv_orig",
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(noSecResolve.status, 400);
  assert.equal(captured.length, callsBeforeNoSec);
  assert.equal(
    ((await noSecResolve.json()) as { status: string }).status,
    "failed",
  );
  const noSecRow = await storage.getCloudConnectorApproval(
    "sub_edge",
    noSecAppr.approvalId,
  );
  assert.equal(noSecRow?.status, "failed");
  assert.equal(noSecRow?.argsJson, "{}");

  // 2. Notion create_page & Linear create_issue produce proper structured payloads on approve:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/notion", {
      body: JSON.stringify({
        displayName: "Notion",
        explicitOptIn: true,
        providerKind: "notion",
        secret: "notion_tok",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const notionReq = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/notion/invoke", {
      body: JSON.stringify({
        args: {
          content: "First paragraph",
          parentPageId: "page_parent_9",
          title: "Sprint Plan",
        },
        toolName: "create_page",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(notionReq.status, 202);
  const notionAppr = (
    (await notionReq.json()) as {
      approval: { approvalId: string; argsDigest: string };
    }
  ).approval;
  const notionApprove = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${notionAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: notionAppr.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(notionApprove.status, 200);
  const notionCall = captured.find(
    (c) => c.url === "https://api.notion.com/v1/pages",
  );
  assert.ok(notionCall?.body);
  const notionPayload = JSON.parse(notionCall.body) as {
    parent: { page_id: string };
    properties: { title: { title: { text: { content: string } }[] } };
  };
  assert.equal(notionPayload.parent.page_id, "page_parent_9");
  assert.equal(
    notionPayload.properties.title.title[0]?.text.content,
    "Sprint Plan",
  );

  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear", {
      body: JSON.stringify({
        displayName: "Linear",
        explicitOptIn: true,
        providerKind: "linear",
        secret: "linear_tok",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const linearReq = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({
        args: {
          description: "Repro steps",
          teamId: "team_eng",
          title: "Fix sync bug",
        },
        toolName: "create_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linearReq.status, 202);
  const linearAppr = (
    (await linearReq.json()) as {
      approval: { approvalId: string; argsDigest: string };
    }
  ).approval;
  const linearApprove = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${linearAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: linearAppr.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(linearApprove.status, 200);

  // 3. PUT changing endpointUrl WITH explicit new secret keeps ONLY new secret, increments revision, and wipes pending approvals:
  await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-rot", {
      body: JSON.stringify({
        displayName: "MCP 1",
        endpointUrl: "https://one.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
        secret: "old_secret_1",
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  const pendMcp = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-rot/invoke", {
      body: JSON.stringify({ args: { x: 1 }, toolName: "do_something" }),
      headers: auth,
      method: "POST",
    }),
  );
  const pendMcpId = (
    (await pendMcp.json()) as { approval: { approvalId: string } }
  ).approval.approvalId;

  const repointWithNewSec = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-rot", {
      body: JSON.stringify({
        displayName: "MCP 2",
        endpointUrl: "https://two.example.com/rpc",
        explicitOptIn: true,
        providerKind: "remote_mcp",
        secret: ["brand", "new", "secret", "2"].join("_"),
      }),
      headers: auth,
      method: "PUT",
    }),
  );
  assert.equal(repointWithNewSec.status, 200);
  const repointStored = await storage.getCloudConnector("sub_edge", "mcp-rot");
  assert.equal(repointStored?.revision, 2);
  assert.ok(repointStored?.encryptedSecretJson);
  const decryptedNew = decryptCloudConnectorSecretPayload({
    connectorId: "mcp-rot",
    encryptedSecretJson: repointStored.encryptedSecretJson,
    masterKey: MASTER_KEY,
    subscriptionId: "sub_edge",
  });
  assert.equal(decryptedNew.accessToken, "brand_new_secret_2");
  assert.equal(
    (await storage.getCloudConnectorApproval("sub_edge", pendMcpId))?.status,
    "denied",
  );

  // 4. DELETE connector immediately denies & wipes pending approvals:
  const pendBeforeDel = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-rot/invoke", {
      body: JSON.stringify({ args: { y: 2 }, toolName: "do_something" }),
      headers: auth,
      method: "POST",
    }),
  );
  const pendBeforeDelId = (
    (await pendBeforeDel.json()) as { approval: { approvalId: string } }
  ).approval.approvalId;
  const delRes = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/mcp-rot", {
      headers: auth,
      method: "DELETE",
    }),
  );
  assert.equal(delRes.status, 200);
  const delApprRow = await storage.getCloudConnectorApproval(
    "sub_edge",
    pendBeforeDelId,
  );
  assert.equal(delApprRow?.status, "denied");
  assert.equal(delApprRow?.argsJson, "{}");

  // 5. 307 redirect on OAuth token refresh endpoint is refused with ZERO refresh_token forwarding:
  const desktopEdgeAuth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_edge",
    "99999999-9999-4999-8999-999999999999",
    "macos",
  );
  const redirOAuthExchangeUrl = "https://oauth-redir.example.com/token";
  await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/mcp-oauth/promote",
      {
        body: JSON.stringify({
          displayName: "MCP OAuth",
          endpointUrl: "https://mcp-oauth.example.com/rpc",
          explicitOptIn: true,
          oauthBundle: {
            accessToken: "expired_at",
            expiresAt: new Date(nowMs - 10_000).toISOString(),
            refreshToken: ["do", "not", "forward", "rt"].join("_"),
            tokenEndpoint: redirOAuthExchangeUrl,
          },
          providerKind: "remote_mcp",
        }),
        headers: desktopEdgeAuth,
        method: "POST",
      },
    ),
  );
  const redirRefresh = await handler.fetch(
    new Request(
      "https://sync.teyrin.app/v1/cloud-connectors/mcp-oauth/access-token",
      { headers: desktopEdgeAuth, method: "POST" },
    ),
  );
  assert.equal(redirRefresh.status, 502);
  assert.ok(!captured.some((c) => c.url.includes("steal.example.com")));
});

test("Finding 2: Team plan per-owner isolation across connectors, approvals, briefings & push, mandatory X-Teyrin-Owner-Id on Team plans, never exporting static keys, and desktop-only /access-token & /demote (InMemory & Real SQLite D1)", async () => {
  for (const mode of ["in-memory", "sqlite-d1"] as const) {
    const sqlite = mode === "sqlite-d1" ? createSqliteD1Adapter() : undefined;
    try {
      const storage = sqlite
        ? new D1SyncStorageV1(sqlite.d1)
        : new InMemorySyncStorageV1();
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const nowMs = Date.UTC(2026, 11, 29, 16, 0, 0);

      const makeTeamAuth = (
        deviceId: string,
        platform: "android" | "ios" | "linux" | "macos" | "windows",
        ownerHeader?: string,
      ): Record<string, string> => {
        const token = signLicence(
          {
            deviceId,
            expiresAt: nowMs + 86_400_000,
            issuedAt: nowMs,
            paidThrough: nowMs + 30 * 86_400_000,
            plan: "business",
            seats: 5,
            subscriptionId: "sub_team_acme",
            v: 1,
          },
          privateKey,
        );
        return {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Teyrin-Platform": platform,
          ...(ownerHeader !== undefined
            ? { "X-Teyrin-Owner-Id": ownerHeader }
            : {}),
        };
      };

      const aliceOwnerHeader = "a".repeat(64);
      const bobOwnerHeader = "b".repeat(64);

      const aliceMac = makeTeamAuth(
        "11111111-1111-4111-8111-111111111111",
        "macos",
        aliceOwnerHeader,
      );
      const alicePhone = makeTeamAuth(
        "22222222-2222-4222-8222-222222222222",
        "ios",
        aliceOwnerHeader,
      );
      const bobMac = makeTeamAuth(
        "33333333-3333-4333-8333-333333333333",
        "macos",
        bobOwnerHeader,
      );
      const missingOwnerTeam = makeTeamAuth(
        "44444444-4444-4444-8444-444444444444",
        "macos",
      );
      const shortInvalidOwnerTeam = makeTeamAuth(
        "55555555-5555-4555-8555-555555555555",
        "macos",
        "too-short",
      );

      const upstreamUrls: string[] = [];
      const handler = createSyncHandler({
        cloudConnectorMasterKey: MASTER_KEY,
        fetcher: async (input) => {
          const url = String(input);
          upstreamUrls.push(url);
          if (url.startsWith("https://api.stripe.com/")) {
            return Response.json({
              data: [{ amount: 5000, currency: "gbp", status: "succeeded" }],
            });
          }
          if (url.startsWith("https://graph.microsoft.com/")) {
            return Response.json({
              value: [{ subject: "Alice Private Deal" }],
            });
          }
          return Response.json({ ok: true });
        },
        licencePublicKey: publicKey,
        now: () => nowMs,
        storage,
      });

      // 1. Multi-seat / Team plans MUST refuse missing or invalid X-Teyrin-Owner-Id on connectors, approvals, briefings & push:
      for (const badHeaders of [missingOwnerTeam, shortInvalidOwnerTeam]) {
        for (const path of [
          "/v1/cloud-connectors",
          "/v1/cloud-connectors/approvals",
          "/v1/cloud-briefings",
          "/v1/push/devices",
        ]) {
          const res = await handler.fetch(
            new Request(`https://sync.teyrin.app${path}`, {
              headers: badHeaders,
              method: "GET",
            }),
          );
          assert.equal(res.status, 403, `Team ${path} must return 403`);
          assert.equal(
            ((await res.json()) as { error: string }).error,
            "owner_scope_required",
          );
        }
      }

      const syntheticStripeKey = ["sk", "live", "alice", "99999999999999"].join(
        "_",
      );
      const syntheticGhPat = ["ghp", "alice", "pat", "1234567890abcdef"].join(
        "_",
      );
      const syntheticNotionKey = ["secret", "notion", "alice", "xyz123"].join(
        "_",
      );
      const syntheticLinearKey = ["lin", "api", "alice", "abcdef123456"].join(
        "_",
      );

      // 2. Alice connects M365 OAuth + Stripe/GitHub/Notion/Linear/MCP static keys + disguised non-refreshable OAuth:
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/m365/promote",
              {
                body: JSON.stringify({
                  displayName: "Alice M365",
                  explicitOptIn: true,
                  oauthBundle: {
                    accessToken: "alice_m365_at_1",
                    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
                    refreshToken: "alice_m365_rt_1",
                    tokenEndpoint:
                      "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                  },
                  providerKind: "microsoft_365",
                }),
                headers: aliceMac,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      for (const [id, kind, secret, ep] of [
        ["stripe", "stripe", syntheticStripeKey, undefined],
        ["github", "github", syntheticGhPat, undefined],
        ["notion", "notion", syntheticNotionKey, undefined],
        ["linear", "linear", syntheticLinearKey, undefined],
        [
          "static-mcp",
          "remote_mcp",
          ["bearer", "static", "mcp", "key"].join("_"),
          "https://mcp-static.example.com/rpc",
        ],
      ] as const) {
        assert.equal(
          (
            await handler.fetch(
              new Request(`https://sync.teyrin.app/v1/cloud-connectors/${id}`, {
                body: JSON.stringify({
                  displayName: `Alice ${id}`,
                  ...(ep ? { endpointUrl: ep } : {}),
                  explicitOptIn: true,
                  providerKind: kind,
                  secret,
                }),
                headers: aliceMac,
                method: "PUT",
              }),
            )
          ).status,
          200,
        );
      }

      // Disguised static key uploaded as oauthBundle with NO refreshToken and NO expiresAt:
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/disguised/promote",
              {
                body: JSON.stringify({
                  displayName: "Disguised",
                  explicitOptIn: true,
                  oauthBundle: { accessToken: syntheticStripeKey },
                  providerKind: "stripe",
                }),
                headers: aliceMac,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );

      // 3. Static keys MUST NEVER be exported from /access-token — even by Alice on her own Mac!
      for (const staticId of [
        "stripe",
        "github",
        "notion",
        "linear",
        "static-mcp",
        "disguised",
      ]) {
        const res = await handler.fetch(
          new Request(
            `https://sync.teyrin.app/v1/cloud-connectors/${staticId}/access-token`,
            { headers: aliceMac, method: "POST" },
          ),
        );
        assert.equal(
          res.status,
          403,
          `${staticId} MUST refuse /access-token with 403`,
        );
        const body = (await res.json()) as { error: string; message: string };
        assert.equal(body.error, "static_secret_not_exportable");
        assert.equal(
          body.message,
          "Fixed API keys are never exported from Teyrin Cloud.",
        );
      }

      // 4. Alice's phone CANNOT call /access-token or /demote (403 desktop_client_required):
      const phoneAccessRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: alicePhone, method: "POST" },
        ),
      );
      assert.equal(phoneAccessRes.status, 403);
      assert.equal(
        ((await phoneAccessRes.json()) as { error: string }).error,
        "desktop_client_required",
      );
      const phoneDemoteRes = await handler.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/demote", {
          headers: alicePhone,
          method: "POST",
        }),
      );
      assert.equal(phoneDemoteRes.status, 403);
      assert.equal(
        ((await phoneDemoteRes.json()) as { error: string }).error,
        "desktop_client_required",
      );

      // Alice's Mac CAN fetch short-lived OAuth token for her own M365:
      const aliceM365Token = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: aliceMac, method: "POST" },
        ),
      );
      assert.equal(aliceM365Token.status, 200);
      assert.equal(
        ((await aliceM365Token.json()) as { accessToken: string }).accessToken,
        "alice_m365_at_1",
      );

      // 5. Alice creates a pending approval on Stripe:
      const aliceApprovalRes = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/stripe/invoke",
          {
            body: JSON.stringify({
              args: { charge: "ch_alice_1", amount: 500 },
              toolName: "create_refund",
            }),
            headers: alicePhone,
            method: "POST",
          },
        ),
      );
      assert.equal(aliceApprovalRes.status, 202);
      const aliceApproval = (
        (await aliceApprovalRes.json()) as {
          approval: { approvalId: string; argsDigest: string };
        }
      ).approval;

      // 6. Colleague Bob on the SAME Team subscription is 100% isolated from Alice:
      const bobList = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors", {
            headers: bobMac,
            method: "GET",
          }),
        )
      ).json()) as { connectors: unknown[] };
      assert.equal(bobList.connectors.length, 0);

      for (const [method, path, body] of [
        ["POST", "/v1/cloud-connectors/m365/test", undefined],
        [
          "POST",
          "/v1/cloud-connectors/m365/invoke",
          JSON.stringify({ args: {}, toolName: "search_mail" }),
        ],
        ["POST", "/v1/cloud-connectors/m365/access-token", undefined],
        ["POST", "/v1/cloud-connectors/m365/demote", undefined],
        ["DELETE", "/v1/cloud-connectors/m365", undefined],
        [
          "POST",
          `/v1/cloud-connectors/approvals/${aliceApproval.approvalId}/resolve`,
          JSON.stringify({
            argsDigest: aliceApproval.argsDigest,
            decision: "approve",
          }),
        ],
      ] as const) {
        const res = await handler.fetch(
          new Request(`https://sync.teyrin.app${path}`, {
            ...(body !== undefined ? { body } : {}),
            headers: bobMac,
            method,
          }),
        );
        assert.equal(
          res.status,
          404,
          `Colleague Bob ${method} ${path} must return 404`,
        );
      }

      const bobApprovals = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/approvals", {
            headers: bobMac,
            method: "GET",
          }),
        )
      ).json()) as { approvals: unknown[] };
      assert.equal(bobApprovals.approvals.length, 0);

      // Bob CANNOT brief from Alice's Stripe or M365 connectors (0 upstream calls!):
      const callsBeforeBobBriefing = upstreamUrls.length;
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-briefings/bob-snoop",
              {
                body: JSON.stringify({
                  includeConnectorIds: ["stripe", "m365"],
                  localHour: 8,
                  localMinute: 0,
                  scheduleKind: "daily",
                  timezone: "UTC",
                  title: "Bob Briefing",
                }),
                headers: bobMac,
                method: "PUT",
              },
            ),
          )
        ).status,
        200,
      );
      const bobBriefRun = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-briefings/bob-snoop/run-now",
          { headers: bobMac, method: "POST" },
        ),
      );
      assert.equal(bobBriefRun.status, 200);
      assert.equal(upstreamUrls.length, callsBeforeBobBriefing);
      const bobBriefJson = (await bobBriefRun.json()) as {
        run: { contentMarkdown: string; status: string };
      };
      assert.equal(bobBriefJson.run.status, "failed");
      assert.ok(
        !bobBriefJson.run.contentMarkdown.includes("Alice Private Deal"),
      );

      // Bob CAN connect his OWN "m365" connector without clobbering Alice's!
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/cloud-connectors/m365/promote",
              {
                body: JSON.stringify({
                  displayName: "Bob M365",
                  explicitOptIn: true,
                  oauthBundle: {
                    accessToken: "bob_m365_at_1",
                    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
                    refreshToken: "bob_m365_rt_1",
                    tokenEndpoint:
                      "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                  },
                  providerKind: "microsoft_365",
                }),
                headers: bobMac,
                method: "POST",
              },
            ),
          )
        ).status,
        200,
      );
      const aliceStillOwn = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: aliceMac, method: "POST" },
        ),
      );
      assert.equal(
        ((await aliceStillOwn.json()) as { accessToken: string }).accessToken,
        "alice_m365_at_1",
      );
      const bobOwn = await handler.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: bobMac, method: "POST" },
        ),
      );
      assert.equal(
        ((await bobOwn.json()) as { accessToken: string }).accessToken,
        "bob_m365_at_1",
      );

      // Push devices are also strictly isolated by ownerId on Team plans:
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/push/devices/alice-iphone",
              {
                body: JSON.stringify({
                  platform: "ios",
                  pushToken: ["apns", "alice", "tok", "123456"].join("_"),
                }),
                headers: alicePhone,
                method: "PUT",
              },
            ),
          )
        ).status,
        200,
      );
      const bobPushList = (await (
        await handler.fetch(
          new Request("https://sync.teyrin.app/v1/push/devices", {
            headers: bobMac,
            method: "GET",
          }),
        )
      ).json()) as { devices: unknown[] };
      assert.equal(bobPushList.devices.length, 0);
      assert.equal(
        (
          await handler.fetch(
            new Request(
              "https://sync.teyrin.app/v1/push/devices/alice-iphone",
              {
                headers: bobMac,
                method: "DELETE",
              },
            ),
          )
        ).status,
        404,
      );
    } finally {
      sqlite?.db.close();
    }
  }
});

test("Finding 4: Two separate Worker isolates sharing one real SQLite D1 DB serialize single-use refresh token rotation via DB lock (exactly 1 OAuth call) + /demote hands rotated OAuth bundle back and never returns static keys", async () => {
  const { db, d1 } = createSqliteD1Adapter();
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const nowMs = Date.UTC(2026, 11, 29, 17, 0, 0);

    const macAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_dist_lock",
      "11111111-1111-4111-8111-111111111111",
      "macos",
    );
    const winAuth = makeTestAuth(
      privateKey,
      nowMs,
      "sub_dist_lock",
      "22222222-2222-4222-8222-222222222222",
      "windows",
    );

    let activeRefreshToken = "rt_single_use_1";
    let generation = 1;
    let oauthRefreshCalls = 0;

    const mockOAuthFetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://oauth.strict-rotate.example.com/token") {
        oauthRefreshCalls += 1;
        const form = new URLSearchParams(String(init?.body ?? ""));
        const presented = form.get("refresh_token");
        // Artificial network latency so both isolates truly contend on the DB lock!
        await new Promise((r) => setTimeout(r, 80));
        if (presented !== activeRefreshToken) {
          return Response.json(
            {
              error: "invalid_grant",
              error_description: "Single-use refresh token already spent!",
            },
            { status: 400 },
          );
        }
        generation += 1;
        activeRefreshToken = `rt_single_use_${generation}`;
        return Response.json({
          access_token: `at_single_use_${generation}`,
          expires_in: 3600,
          refresh_token: activeRefreshToken,
          scope: "Mail.Read Calendars.Read",
        });
      }
      return Response.json({ ok: true });
    };

    // TWO completely separate Worker isolates (separate in-memory refreshLocks maps!)
    // backed by the SAME SQLite D1 database:
    const isolateA = createSyncHandler({
      cloudConnectorMasterKey: MASTER_KEY,
      fetcher: mockOAuthFetcher,
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage: new D1SyncStorageV1(d1),
    });
    const isolateB = createSyncHandler({
      cloudConnectorMasterKey: MASTER_KEY,
      fetcher: mockOAuthFetcher,
      licencePublicKey: publicKey,
      now: () => nowMs,
      storage: new D1SyncStorageV1(d1),
    });

    // Promote an expired OAuth bundle via Isolate A:
    assert.equal(
      (
        await isolateA.fetch(
          new Request(
            "https://sync.teyrin.app/v1/cloud-connectors/m365/promote",
            {
              body: JSON.stringify({
                displayName: "Microsoft 365",
                explicitOptIn: true,
                oauthBundle: {
                  accessToken: "at_single_use_1",
                  clientId: "teyrin-desktop",
                  expiresAt: new Date(nowMs - 60_000).toISOString(),
                  refreshToken: "rt_single_use_1",
                  scope: "Mail.Read Calendars.Read",
                  tokenEndpoint:
                    "https://oauth.strict-rotate.example.com/token",
                },
                providerKind: "microsoft_365",
              }),
              headers: macAuth,
              method: "POST",
            },
          ),
        )
      ).status,
      200,
    );

    // Concurrently call /access-token on Isolate A AND Isolate B:
    const [resA, resB] = await Promise.all([
      isolateA.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: macAuth, method: "POST" },
        ),
      ),
      isolateB.fetch(
        new Request(
          "https://sync.teyrin.app/v1/cloud-connectors/m365/access-token",
          { headers: winAuth, method: "POST" },
        ),
      ),
    ]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal(
      oauthRefreshCalls,
      1,
      "Two separate Worker isolates MUST call single-use OAuth server EXACTLY ONCE",
    );
    const jsonA = (await resA.json()) as {
      accessToken: string;
      refreshed: boolean;
    };
    const jsonB = (await resB.json()) as {
      accessToken: string;
      refreshed: boolean;
    };
    assert.equal(jsonA.accessToken, "at_single_use_2");
    assert.equal(jsonB.accessToken, "at_single_use_2");
    assert.equal([jsonA.refreshed, jsonB.refreshed].filter(Boolean).length, 1);

    // DB lock columns MUST be cleanly cleared after refresh completes:
    const lockRow = db
      .prepare(
        "SELECT refresh_lock_owner, refresh_lock_until FROM cloud_connectors WHERE subscription_id = 'sub_dist_lock' AND connector_id = 'm365'",
      )
      .get() as {
      refresh_lock_owner: string | null;
      refresh_lock_until: number | null;
    };
    assert.equal(lockRow.refresh_lock_owner, null);
    assert.equal(lockRow.refresh_lock_until, null);

    // Create a pending approval so we can prove /demote denies & wipes it too:
    const pendingRes = await isolateB.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/invoke", {
        body: JSON.stringify({
          args: {
            body: "Hello",
            subject: "Before demote",
            to: "pat@example.invalid",
          },
          toolName: "send_mail",
        }),
        headers: macAuth,
        method: "POST",
      }),
    );
    assert.equal(pendingRes.status, 202);
    const pendingId = (
      (await pendingRes.json()) as { approval: { approvalId: string } }
    ).approval.approvalId;

    // Desktop calls POST /v1/cloud-connectors/m365/demote -> receives live rotated rt_single_use_2!
    const demoteRes = await isolateA.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/m365/demote", {
        headers: macAuth,
        method: "POST",
      }),
    );
    assert.equal(demoteRes.status, 200);
    const demoteJson = (await demoteRes.json()) as {
      deleted: boolean;
      oauthBundle?: {
        accessToken: string;
        clientId?: string;
        refreshToken?: string;
        tokenEndpoint?: string;
      };
      ok: boolean;
    };
    assert.equal(demoteJson.ok, true);
    assert.equal(demoteJson.deleted, true);
    assert.equal(demoteJson.oauthBundle?.accessToken, "at_single_use_2");
    assert.equal(demoteJson.oauthBundle?.refreshToken, "rt_single_use_2");
    assert.equal(demoteJson.oauthBundle?.clientId, "teyrin-desktop");
    assert.equal(
      demoteJson.oauthBundle?.tokenEndpoint,
      "https://oauth.strict-rotate.example.com/token",
    );

    // Cloud connector is deleted and pending approval is denied & wiped:
    const afterDemoteList = (await (
      await isolateB.fetch(
        new Request("https://sync.teyrin.app/v1/cloud-connectors", {
          headers: macAuth,
          method: "GET",
        }),
      )
    ).json()) as { connectors: unknown[] };
    assert.equal(afterDemoteList.connectors.length, 0);
    const approvalAfterDemote = db
      .prepare(
        "SELECT status, args_json FROM cloud_connector_approvals WHERE approval_id = ?",
      )
      .get(pendingId) as { args_json: string; status: string };
    assert.equal(approvalAfterDemote.status, "denied");
    assert.equal(approvalAfterDemote.args_json, "{}");

    // Desktop uses the handed-back rotated refresh token locally -> succeeds!
    const localRefreshRes = await mockOAuthFetcher(
      demoteJson.oauthBundle!.tokenEndpoint!,
      {
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: demoteJson.oauthBundle!.refreshToken!,
        }).toString(),
        method: "POST",
      },
    );
    assert.equal(localRefreshRes.status, 200);
    assert.equal(
      ((await localRefreshRes.json()) as { access_token: string }).access_token,
      "at_single_use_3",
    );

    // Demoting a static-key connector deletes it cleanly WITHOUT returning the static key!
    assert.equal(
      (
        await isolateA.fetch(
          new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe", {
            body: JSON.stringify({
              displayName: "Stripe",
              explicitOptIn: true,
              providerKind: "stripe",
              secret: ["sk", "live", "demote", "neverexport123"].join("_"),
            }),
            headers: macAuth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
    const demoteStatic = await isolateA.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe/demote", {
        headers: macAuth,
        method: "POST",
      }),
    );
    assert.equal(demoteStatic.status, 200);
    const demoteStaticJson = (await demoteStatic.json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(demoteStaticJson, { deleted: true, ok: true });
    assert.equal("oauthBundle" in demoteStaticJson, false);
  } finally {
    db.close();
  }
});

test("Finding 12: Connector tool options — Stripe pi_/ch_/py_/id refunds, GitHub query search & state/labels, Linear query issueSearch, Linear list_teams & teamName/teamKey lookup", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const nowMs = Date.UTC(2026, 11, 29, 18, 0, 0);
  const auth = makeTestAuth(
    privateKey,
    nowMs,
    "sub_finding12",
    "11111111-1111-4111-8111-111111111111",
    "ios",
  );

  const calls: {
    readonly body?: string;
    readonly method: string;
    readonly url: string;
  }[] = [];

  const handler = createSyncHandler({
    cloudConnectorMasterKey: MASTER_KEY,
    fetcher: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ ...(body !== undefined ? { body } : {}), method, url });

      if (url === "https://api.stripe.com/v1/refunds") {
        return Response.json({ id: "re_ok_1", status: "succeeded" });
      }
      if (url.startsWith("https://api.github.com/search/issues")) {
        return Response.json({
          items: [
            {
              events_url: "https://api.github.com/huge/events",
              html_url: "https://github.com/acme/app/issues/77",
              labels: [{ name: "bug" }],
              number: 77,
              state: "open",
              title: "Fix login bug on iOS",
              updated_at: "2026-12-29T12:00:00Z",
              user: { login: "alice" },
            },
          ],
          total_count: 1,
        });
      }
      if (url.startsWith("https://api.github.com/repos/acme/app/issues")) {
        return Response.json([
          { number: 12, state: "closed", title: "Old closed issue" },
        ]);
      }
      if (url === "https://api.linear.app/graphql") {
        const gql = JSON.parse(body ?? "{}") as {
          readonly query?: string;
          readonly variables?: Record<string, unknown>;
        };
        if (gql.query?.includes("teams(")) {
          return Response.json({
            data: {
              teams: {
                nodes: [
                  { id: "team_eng_uuid", key: "ENG", name: "Engineering" },
                  { id: "team_ops_uuid", key: "OPS", name: "Operations" },
                ],
              },
            },
          });
        }
        if (gql.query?.includes("issueSearch(")) {
          return Response.json({
            data: {
              issueSearch: {
                nodes: [
                  {
                    id: "iss_1",
                    identifier: "ENG-42",
                    state: { name: "In Progress" },
                    team: {
                      id: "team_eng_uuid",
                      key: "ENG",
                      name: "Engineering",
                    },
                    title: "Login bug in mobile client",
                    url: "https://linear.app/acme/issue/ENG-42",
                  },
                ],
              },
            },
          });
        }
        if (gql.query?.includes("issueCreate(")) {
          return Response.json({
            data: {
              issueCreate: {
                issue: {
                  id: "iss_new",
                  identifier: "ENG-99",
                  url: "https://linear.app/acme/issue/ENG-99",
                },
                success: true,
              },
            },
          });
        }
        return Response.json({ data: { issues: { nodes: [] } } });
      }
      return Response.json({ ok: true });
    },
    licencePublicKey: publicKey,
    now: () => nowMs,
    storage: new InMemorySyncStorageV1(),
  });

  for (const [id, kind] of [
    ["stripe", "stripe"],
    ["github", "github"],
    ["linear", "linear"],
  ] as const) {
    assert.equal(
      (
        await handler.fetch(
          new Request(`https://sync.teyrin.app/v1/cloud-connectors/${id}`, {
            body: JSON.stringify({
              displayName: id,
              explicitOptIn: true,
              providerKind: kind,
              secret: `tok_${id}_123`,
            }),
            headers: auth,
            method: "PUT",
          }),
        )
      ).status,
      200,
    );
  }

  // 1. Stripe create_refund: payment_intent, charge=pi_..., id=pi_..., charge=ch_..., charge=py_..., id=ch_...
  const approveStripeRefund = async (args: Record<string, unknown>) => {
    const invoke = await handler.fetch(
      new Request("https://sync.teyrin.app/v1/cloud-connectors/stripe/invoke", {
        body: JSON.stringify({ args, toolName: "create_refund" }),
        headers: auth,
        method: "POST",
      }),
    );
    assert.equal(invoke.status, 202);
    const { approval } = (await invoke.json()) as {
      approval: { approvalId: string; argsDigest: string };
    };
    const resolve = await handler.fetch(
      new Request(
        `https://sync.teyrin.app/v1/cloud-connectors/approvals/${approval.approvalId}/resolve`,
        {
          body: JSON.stringify({
            argsDigest: approval.argsDigest,
            decision: "approve",
          }),
          headers: auth,
          method: "POST",
        },
      ),
    );
    assert.equal(resolve.status, 200);
    return new URLSearchParams(calls.at(-1)?.body ?? "");
  };

  const piDirect = await approveStripeRefund({
    amount: 999,
    payment_intent: "pi_direct_123",
  });
  assert.equal(piDirect.get("payment_intent"), "pi_direct_123");
  assert.equal(piDirect.get("charge"), null);
  assert.equal(piDirect.get("amount"), "999");

  const piViaCharge = await approveStripeRefund({ charge: "pi_passed_as_ch" });
  assert.equal(piViaCharge.get("payment_intent"), "pi_passed_as_ch");
  assert.equal(piViaCharge.get("charge"), null);

  const piViaId = await approveStripeRefund({ id: "pi_passed_as_id" });
  assert.equal(piViaId.get("payment_intent"), "pi_passed_as_id");
  assert.equal(piViaId.get("charge"), null);

  const chDirect = await approveStripeRefund({ charge: "ch_classic_456" });
  assert.equal(chDirect.get("charge"), "ch_classic_456");
  assert.equal(chDirect.get("payment_intent"), null);

  const pyDirect = await approveStripeRefund({ charge: "py_payment_789" });
  assert.equal(pyDirect.get("charge"), "py_payment_789");
  assert.equal(pyDirect.get("payment_intent"), null);

  const chViaId = await approveStripeRefund({ id: "ch_via_id_321" });
  assert.equal(chViaId.get("charge"), "ch_via_id_321");
  assert.equal(chViaId.get("payment_intent"), null);

  // 2. GitHub list_issues with query -> /search/issues + normalised items!
  const ghSearch = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: { limit: 5, query: "login bug", repo: "acme/app", state: "open" },
        toolName: "list_issues",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(ghSearch.status, 200);
  const ghSearchUrl = new URL(calls.at(-1)!.url);
  assert.equal(ghSearchUrl.pathname, "/search/issues");
  assert.equal(
    ghSearchUrl.searchParams.get("q"),
    "login bug repo:acme/app is:issue is:open",
  );
  assert.equal(ghSearchUrl.searchParams.get("per_page"), "5");
  const ghSearchBody = (await ghSearch.json()) as {
    result: { content: string };
  };
  const normGh = JSON.parse(ghSearchBody.result.content) as {
    items: { number: number; title: string }[];
    total_count: number;
  };
  assert.equal(normGh.total_count, 1);
  assert.equal(normGh.items[0]?.number, 77);
  assert.equal(normGh.items[0]?.title, "Fix login bug on iOS");
  assert.equal(
    "events_url" in (normGh.items[0] as Record<string, unknown>),
    false,
  );

  // GitHub list_issues without query forwards state & labels to /repos/{owner}/{repo}/issues:
  const ghRepoList = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/github/invoke", {
      body: JSON.stringify({
        args: {
          labels: "bug,p1",
          limit: 15,
          repo: "acme/app",
          state: "closed",
        },
        toolName: "list_issues",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(ghRepoList.status, 200);
  const ghRepoUrl = new URL(calls.at(-1)!.url);
  assert.equal(ghRepoUrl.pathname, "/repos/acme/app/issues");
  assert.equal(ghRepoUrl.searchParams.get("state"), "closed");
  assert.equal(ghRepoUrl.searchParams.get("labels"), "bug,p1");
  assert.equal(ghRepoUrl.searchParams.get("per_page"), "15");

  // 3. Linear list_issues with query -> GraphQL issueSearch!
  const linSearch = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({
        args: { limit: 7, query: "login bug" },
        toolName: "list_issues",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linSearch.status, 200);
  const linSearchReq = JSON.parse(calls.at(-1)!.body!) as {
    query: string;
    variables: { first: number; query: string };
  };
  assert.ok(linSearchReq.query.includes("issueSearch("));
  assert.deepEqual(linSearchReq.variables, { first: 7, query: "login bug" });

  // 4. Linear list_teams runs read-only without approval!
  const linTeams = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({ args: {}, toolName: "list_teams" }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linTeams.status, 200);
  const linTeamsBody = (await linTeams.json()) as {
    result: { content: string };
  };
  assert.ok(linTeamsBody.result.content.includes("Engineering"));
  assert.ok(linTeamsBody.result.content.includes("team_ops_uuid"));

  // 5. Linear create_issue with teamName & teamKey resolves teamId automatically before approval!
  const linCreateByName = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({
        args: {
          description: "Repro steps",
          teamName: "engineering",
          title: "Fix mobile auth",
        },
        toolName: "create_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linCreateByName.status, 202);
  const linAppr = (
    (await linCreateByName.json()) as {
      approval: {
        approvalId: string;
        args: Record<string, unknown>;
        argsDigest: string;
      };
    }
  ).approval;
  assert.equal(linAppr.args["teamId"], "team_eng_uuid");
  assert.equal(linAppr.args["teamName"], "Engineering");

  const linApproveRes = await handler.fetch(
    new Request(
      `https://sync.teyrin.app/v1/cloud-connectors/approvals/${linAppr.approvalId}/resolve`,
      {
        body: JSON.stringify({
          argsDigest: linAppr.argsDigest,
          decision: "approve",
        }),
        headers: auth,
        method: "POST",
      },
    ),
  );
  assert.equal(linApproveRes.status, 200);
  const linCreateGql = JSON.parse(calls.at(-1)!.body!) as {
    variables: { teamId: string; title: string };
  };
  assert.equal(linCreateGql.variables.teamId, "team_eng_uuid");
  assert.equal(linCreateGql.variables.title, "Fix mobile auth");

  // Resolve by teamKey ("OPS"):
  const linCreateByKey = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({
        args: { teamKey: "ops", title: "Rotate certs" },
        toolName: "create_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linCreateByKey.status, 202);
  assert.equal(
    (
      (await linCreateByKey.json()) as {
        approval: { args: { teamId: string } };
      }
    ).approval.args.teamId,
    "team_ops_uuid",
  );

  // Unknown teamName returns 400 invalid_arguments without creating a broken approval:
  const linBadTeam = await handler.fetch(
    new Request("https://sync.teyrin.app/v1/cloud-connectors/linear/invoke", {
      body: JSON.stringify({
        args: { teamName: "ImaginaryTeam", title: "Nope" },
        toolName: "create_issue",
      }),
      headers: auth,
      method: "POST",
    }),
  );
  assert.equal(linBadTeam.status, 400);
  const linBadJson = (await linBadTeam.json()) as {
    error: string;
    message: string;
  };
  assert.equal(linBadJson.error, "invalid_arguments");
  assert.ok(linBadJson.message.includes("Engineering (ENG)"));
});
