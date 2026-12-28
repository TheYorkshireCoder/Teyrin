import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import {
  CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
  NativeCliPolicyError,
  NativeCliSessionPoolV1,
  createLocalCliAdapter,
  createNativeCliProviderAdapter,
  type LocalCliChildProcess,
  type LocalCliDetectionV1,
  type LocalCliSpawnImplementation,
  type NativeCliApprovalRequestV1,
} from "@teyrin/model-fabric";

import { ApprovalBrokerV1 } from "../src/main/approval-broker.js";
import {
  rtGetClaudeCliMcpStatus,
  rtIsClaudeCliMcpEnabled,
  rtSetClaudeCliMcpEnabled,
} from "../src/main/founder-runtime-providers.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import {
  FounderDesktopRuntime,
  bridgeNativeCliApprovalRequest,
  buildNativeCliToolWriteRequest,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const TEST_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T10:00:00.000Z",
  capabilities: [
    "action.approve",
    "action.read",
    "chat.stream",
    "provider.configure",
    "workspace.read",
  ],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "dev_h6",
  expiresAt: "2099-12-01T10:00:00.000Z",
  processInstanceId: "proc_h6",
  scope: {
    tenantId: "ten_h6",
    userId: "usr_h6",
    workspaceId: "ws_h6",
  },
  sessionId: "sess_h6",
  transport: "electron-ipc",
};

const TEST_ENCRYPTION: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

class FakeInteractiveCliChild
  extends EventEmitter
  implements LocalCliChildProcess
{
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42424;
  killed = false;
  readonly receivedJson: Record<string, unknown>[] = [];
  #buffer = "";
  #onJsonLine?: (msg: Record<string, unknown>) => void;

  constructor(onJsonLine?: (msg: Record<string, unknown>) => void) {
    super();
    this.#onJsonLine = onJsonLine;
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.#buffer +=
        typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = this.#buffer.split("\n");
      this.#buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const cleaned = raw.trim();
        if (!cleaned) continue;
        try {
          const parsed = JSON.parse(cleaned) as unknown;
          if (typeof parsed === "object" && parsed !== null) {
            const record = parsed as Record<string, unknown>;
            this.receivedJson.push(record);
            this.#onJsonLine?.(record);
          }
        } catch {
          // Ignore non-JSON lines (e.g. one-shot fallback prompt).
        }
      }
    });
  }

  writeJson(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function makeDetectedClis(): readonly LocalCliDetectionV1[] {
  return [
    {
      authStatus: "authenticated",
      command: "claude",
      displayName: "Claude (Subscription)",
      id: "claude-cli",
      installHint: "Install Claude Code",
      installed: true,
      loginHint: "Run claude login",
      nativeSessionProtocol: "claude-stream-json",
      supportsNativeSession: true,
      version: "1.0.0",
    },
    {
      authStatus: "authenticated",
      command: "codex",
      displayName: "ChatGPT / Codex (Subscription)",
      id: "codex-cli",
      installHint: "Install Codex CLI",
      installed: true,
      loginHint: "Run codex login",
      nativeSessionProtocol: "codex-app-server",
      supportsNativeSession: true,
      version: "1.0.0",
    },
    {
      authStatus: "authenticated",
      command: "agy",
      displayName: "Google Antigravity (Subscription)",
      id: "antigravity-cli",
      installHint: "Install Antigravity CLI",
      installed: true,
      loginHint: "Run agy login",
      nativeSessionProtocol: "acp-stdio",
      supportsNativeSession: true,
      version: "1.0.0",
    },
    {
      authStatus: "authenticated",
      command: "gemini",
      displayName: "Google Gemini (Subscription)",
      id: "gemini-cli",
      installHint: "Install Gemini CLI",
      installed: true,
      loginHint: "Run gemini login",
      supportsNativeSession: false,
      version: "1.0.0",
    },
  ];
}

async function collectStreamText(
  runtime: FounderDesktopRuntime,
  input: Parameters<FounderDesktopRuntime["streamChat"]>[0],
  options?: Parameters<FounderDesktopRuntime["streamChat"]>[2],
): Promise<{ readonly routedProvider?: string; readonly text: string }> {
  let text = "";
  let routedProvider: string | undefined;
  for await (const event of runtime.streamChat(input, undefined, options)) {
    if (event.type === "chat.delta") {
      text += event.content;
    } else if (event.type === "chat.routed") {
      routedProvider = event.route?.profileId;
    }
  }
  return { routedProvider, text };
}

test("bridgeNativeCliApprovalRequest routes through ApprovalBrokerV1 with resource scope, deny-wins, and fail-closed on abort/error", async () => {
  const broker = new ApprovalBrokerV1();
  const worktreePath = join(tmpdir(), "h6-repo-a");
  const context = {
    evaluateApprovalPolicy: (
      req: Parameters<ApprovalBrokerV1["evaluatePolicy"]>[0],
    ) => broker.evaluatePolicy(req),
    projectId: "proj_h6",
    workspaceId: "ws_h6",
    worktreePath,
  };
  const approveWrite = (
    req: Parameters<ApprovalBrokerV1["requestApproval"]>[0],
    signal?: AbortSignal,
  ) => broker.requestApproval(req, { ...(signal ? { signal } : {}) });

  const codexReq: NativeCliApprovalRequestV1 = {
    command: "pnpm test",
    protocol: "codex-app-server",
    providerId: "codex-cli",
    rawParams: { command: "pnpm test" },
    requestId: "req_1",
    summary: "Run unit tests",
    toolName: "command_execution",
  };

  // Verify scoped ToolWriteRequestV1 metadata.
  const built = buildNativeCliToolWriteRequest(codexReq, context);
  assert.equal(built.toolName, "cli.codex-cli.command_execution");
  assert.equal(built.kind, "cli.command_execution");
  assert.equal(built.scope?.worktreePath, worktreePath);
  assert.equal(built.scope?.workspaceId, "ws_h6");
  assert.equal(built.scope?.projectId, "proj_h6");
  assert.equal(built.payload["command"], "pnpm test");
  assert.equal(built.payload["protocol"], "codex-app-server");

  // 1. Approve once via ApprovalBrokerV1.
  const unsubAllow = broker.subscribe((evt) => {
    for (const pending of evt.pending) {
      assert.equal(pending.toolName, "cli.codex-cli.command_execution");
      assert.equal(pending.scope?.workspaceId, "ws_h6");
      broker.decide({
        approvalId: pending.approvalId,
        decision: "allow_once",
        nonce: pending.nonce,
      });
    }
  });
  const ac1 = new AbortController();
  const allowed = await bridgeNativeCliApprovalRequest(
    codexReq,
    approveWrite,
    ac1.signal,
    context,
  );
  unsubAllow();
  assert.equal(allowed.approved, true);
  assert.equal(allowed.scope, "once");

  // 2. Deny via ApprovalBrokerV1.
  const unsubDeny = broker.subscribe((evt) => {
    for (const pending of evt.pending) {
      broker.decide({
        approvalId: pending.approvalId,
        decision: "deny",
        nonce: pending.nonce,
      });
    }
  });
  const denied = await bridgeNativeCliApprovalRequest(
    codexReq,
    approveWrite,
    new AbortController().signal,
    context,
  );
  unsubDeny();
  assert.equal(denied.approved, false);

  // 3. Explicit deny grant overrides an allow grant (deny-wins).
  broker.addGrant({
    effect: "allow",
    scope: { workspaceId: "ws_h6", worktreePath },
    toolName: "cli.codex-cli.command_execution",
  });
  broker.addDenyGrant({
    reason: "Blocked in workspace",
    scope: { workspaceId: "ws_h6", worktreePath },
    toolName: "cli.codex-cli.command_execution",
  });
  let promptedOnDeny = false;
  const unsubCheck = broker.subscribe((evt) => {
    if (evt.pending.length > 0) promptedOnDeny = true;
  });
  const denyWins = await bridgeNativeCliApprovalRequest(
    codexReq,
    approveWrite,
    new AbortController().signal,
    context,
  );
  unsubCheck();
  assert.equal(denyWins.approved, false);
  assert.equal(promptedOnDeny, false);

  // 4. Fail-closed on abort while pending.
  const acAbort = new AbortController();
  const claudeReq: NativeCliApprovalRequestV1 = {
    filePaths: ["src/app.ts"],
    protocol: "claude-stream-json",
    providerId: "claude-cli",
    rawParams: { file_path: "src/app.ts" },
    requestId: "req_2",
    summary: "Edit file",
    toolName: "Edit",
  };
  const pendingPromise = bridgeNativeCliApprovalRequest(
    claudeReq,
    approveWrite,
    acAbort.signal,
    context,
  );
  queueMicrotask(() => acAbort.abort());
  const aborted = await pendingPromise;
  assert.equal(aborted.approved, false);

  // 5. Fail-closed when approveWrite throws or is missing.
  const missing = await bridgeNativeCliApprovalRequest(
    claudeReq,
    undefined,
    new AbortController().signal,
  );
  assert.equal(missing.approved, false);

  const errored = await bridgeNativeCliApprovalRequest(
    claudeReq,
    async () => {
      throw new Error("boom");
    },
    new AbortController().signal,
  );
  assert.equal(errored.approved, false);
});

test("FounderDesktopRuntime wires Claude, Codex, and Antigravity native interactive sessions through ApprovalBrokerV1, reuses pooled sessions, and shuts down cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-h6-e2e-"));
  const workspaceDir = join(root, "repo");
  const pool = new NativeCliSessionPoolV1();
  const broker = new ApprovalBrokerV1();
  const spawnedChildren: FakeInteractiveCliChild[] = [];
  const spawnCounts = new Map<string, number>();
  const spawnedArgsByProvider = new Map<string, readonly string[]>();

  const mockSpawn: LocalCliSpawnImplementation = (command, args) => {
    const providerKey = command.includes("claude")
      ? "claude-cli"
      : command.includes("codex")
        ? "codex-cli"
        : "antigravity-cli";
    spawnCounts.set(providerKey, (spawnCounts.get(providerKey) ?? 0) + 1);
    spawnedArgsByProvider.set(providerKey, [...args]);
    // Security invariant: never bypass CLI permission checks.
    assert.ok(
      !args.includes("--dangerously-skip-permissions"),
      "must never pass --dangerously-skip-permissions",
    );

    if (providerKey === "claude-cli") {
      let turn = 0;
      const child = new FakeInteractiveCliChild((msg) => {
        if (msg["type"] === "user") {
          turn += 1;
          if (turn === 1) {
            child.writeJson({
              session_id: "c_sess_1",
              subtype: "init",
              type: "system",
            });
            child.writeJson({
              request: {
                input: { command: "pnpm test" },
                subtype: "can_use_tool",
                tool_name: "Bash",
              },
              request_id: "c_perm_1",
              type: "control_request",
            });
          } else {
            child.writeJson({
              request: {
                input: { file_path: "src/secret.ts" },
                subtype: "can_use_tool",
                tool_name: "Edit",
              },
              request_id: "c_perm_2",
              type: "control_request",
            });
          }
          return;
        }
        if (msg["type"] === "control_response") {
          const outer = msg["response"] as Record<string, unknown>;
          const inner = outer["response"] as Record<string, unknown>;
          const behavior = String(inner["behavior"]);
          child.writeJson({
            event: {
              delta: { text: `claude:${behavior}`, type: "text_delta" },
              type: "content_block_delta",
            },
            type: "stream_event",
          });
          child.writeJson({
            is_error: false,
            session_id: "c_sess_1",
            type: "result",
            usage: { input_tokens: 20, output_tokens: 5 },
          });
        }
      });
      spawnedChildren.push(child);
      return child;
    }

    if (providerKey === "codex-cli") {
      let turn = 0;
      const child = new FakeInteractiveCliChild((msg) => {
        const method = msg["method"];
        const id = msg["id"];
        if (method === "initialize") {
          child.writeJson({
            id,
            jsonrpc: "2.0",
            result: { userAgent: "codex" },
          });
          return;
        }
        if (method === "thread/start") {
          child.writeJson({
            id,
            jsonrpc: "2.0",
            result: { thread: { id: "thr_h6" } },
          });
          return;
        }
        if (method === "turn/start") {
          turn += 1;
          child.writeJson({
            id,
            jsonrpc: "2.0",
            result: { turn: { id: `t_${turn}` } },
          });
          if (turn === 1) {
            child.writeJson({
              id: 801,
              jsonrpc: "2.0",
              method: "item/commandExecution/requestApproval",
              params: { command: "pnpm lint", cwd: workspaceDir },
            });
          } else {
            child.writeJson({
              id: 802,
              jsonrpc: "2.0",
              method: "item/fileChange/requestApproval",
              params: { files: ["src/a.ts"] },
            });
          }
          return;
        }
        if (msg["id"] === 801 || msg["id"] === 802) {
          const result = msg["result"] as Record<string, unknown>;
          child.writeJson({
            jsonrpc: "2.0",
            method: "item/agentMessage/delta",
            params: { delta: `codex:${String(result["decision"])}` },
          });
          child.writeJson({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              turn: { id: `t_${turn}`, status: "completed" },
              usage: { inputTokens: 18, outputTokens: 6 },
            },
          });
        }
      });
      spawnedChildren.push(child);
      return child;
    }

    // antigravity-cli (ACP stdio)
    const child = new FakeInteractiveCliChild((msg) => {
      const method = msg["method"];
      const id = msg["id"];
      if (method === "initialize") {
        child.writeJson({ id, jsonrpc: "2.0", result: { protocolVersion: 1 } });
        return;
      }
      if (method === "session/new") {
        child.writeJson({
          id,
          jsonrpc: "2.0",
          result: { sessionId: "acp_h6" },
        });
        return;
      }
      if (method === "session/prompt") {
        (child as unknown as { pendingId?: unknown }).pendingId = id;
        child.writeJson({
          id: 701,
          jsonrpc: "2.0",
          method: "session/request_permission",
          params: {
            options: [
              { kind: "allow_once", name: "Allow once", optionId: "opt_ok" },
              { kind: "reject_once", name: "Reject once", optionId: "opt_no" },
            ],
            sessionId: "acp_h6",
            toolCall: {
              kind: "execute",
              locations: [{ path: join(workspaceDir, "pkg.json") }],
              rawInput: { command: "pnpm check" },
              title: "Run check",
              toolCallId: "tc_h6",
            },
          },
        });
        return;
      }
      if (msg["id"] === 701) {
        const result = msg["result"] as Record<string, unknown>;
        const outcome = result["outcome"] as Record<string, unknown>;
        child.writeJson({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_h6",
            update: {
              content: {
                text: `agy:${String(outcome["optionId"])}`,
                type: "text",
              },
              sessionUpdate: "agent_message_chunk",
            },
          },
        });
        const pendingId = (child as unknown as { pendingId?: unknown })
          .pendingId;
        child.writeJson({
          id: pendingId,
          jsonrpc: "2.0",
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 15, outputTokens: 5 },
          },
        });
      }
    });
    spawnedChildren.push(child);
    return child;
  };

  const runtime = await FounderDesktopRuntime.create(
    root,
    TEST_SESSION,
    undefined,
    1,
    "proj_h6",
    {
      createNativeCliProviderAdapter: (opts) =>
        createNativeCliProviderAdapter({
          ...opts,
          platform: "linux",
          resolveCommand: async (cmd) => `/usr/local/bin/${cmd}`,
          spawnImplementation: mockSpawn,
          startupProbeMs: 1,
        }),
      detectLocalClis: async () => makeDetectedClis(),
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
      grantedProjectRoot: workspaceDir,
      nativeCliSessionPool: pool,
      nativeCliSessionsEnabled: true,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  const approvalOpts = {
    approveWrite: (
      req: Parameters<ApprovalBrokerV1["requestApproval"]>[0],
      signal?: AbortSignal,
    ) => broker.requestApproval(req, { ...(signal ? { signal } : {}) }),
    evaluateApprovalPolicy: (
      req: Parameters<ApprovalBrokerV1["evaluatePolicy"]>[0],
    ) => broker.evaluatePolicy(req),
  };

  try {
    // Verify listLocalClis surfaces native session protocol metadata.
    const clis = await runtime.listLocalClis(false);
    assert.equal(
      clis.find((c) => c.id === "claude-cli")?.nativeSessionProtocol,
      "claude-stream-json",
    );
    assert.equal(
      clis.find((c) => c.id === "codex-cli")?.supportsNativeSession,
      true,
    );
    assert.equal(
      clis.find((c) => c.id === "antigravity-cli")?.nativeSessionProtocol,
      "acp-stdio",
    );
    assert.equal(
      clis.find((c) => c.id === "gemini-cli")?.supportsNativeSession,
      false,
    );

    // 1. Claude: Turn 1 approve_once, Turn 2 deny -> single reused process!
    const decisions = ["allow_once", "deny"] as const;
    let decisionIdx = 0;
    const unsubClaude = broker.subscribe((evt) => {
      for (const pending of evt.pending) {
        const nextDecision = decisions[decisionIdx] ?? "deny";
        decisionIdx += 1;
        broker.decide({
          approvalId: pending.approvalId,
          decision: nextDecision,
          nonce: pending.nonce,
        });
      }
    });
    const convClaude = runtime.reserveAttachmentConversation();
    const claude1 = await collectStreamText(
      runtime,
      {
        conversationId: convClaude,
        prompt: "Run tests",
        routeId: "claude-cli",
      },
      approvalOpts,
    );
    const claude2 = await collectStreamText(
      runtime,
      {
        conversationId: convClaude,
        prompt: "Edit secret",
        routeId: "claude-cli",
      },
      approvalOpts,
    );
    unsubClaude();

    assert.equal(claude1.text, "claude:allow");
    assert.equal(claude2.text, "claude:deny");
    assert.equal(spawnCounts.get("claude-cli"), 1, "reused one claude process");

    // 2. Codex: Turn 1 allow_once, Turn 2 explicit deny grant overrides allow grant.
    const unsubCodex = broker.subscribe((evt) => {
      for (const pending of evt.pending) {
        broker.decide({
          approvalId: pending.approvalId,
          decision: "allow_once",
          nonce: pending.nonce,
        });
      }
    });
    const convCodex = runtime.reserveAttachmentConversation();
    const codex1 = await collectStreamText(
      runtime,
      { conversationId: convCodex, prompt: "Lint", routeId: "codex-cli" },
      approvalOpts,
    );
    broker.addGrant({
      effect: "allow",
      scope: {
        projectId: "proj_h6",
        workspaceId: "ws_h6",
        worktreePath: workspaceDir,
      },
      toolName: "cli.codex-cli.filechange",
    });
    broker.addDenyGrant({
      reason: "File edit blocked",
      scope: {
        projectId: "proj_h6",
        workspaceId: "ws_h6",
        worktreePath: workspaceDir,
      },
      toolName: "cli.codex-cli.filechange",
    });
    const codex2 = await collectStreamText(
      runtime,
      { conversationId: convCodex, prompt: "Edit file", routeId: "codex-cli" },
      approvalOpts,
    );
    unsubCodex();

    assert.equal(codex1.text, "codex:accept");
    assert.equal(codex2.text, "codex:decline");
    assert.equal(spawnCounts.get("codex-cli"), 1, "reused one codex process");

    // 3. Antigravity ACP: approve_once routes opt_ok back over JSON-RPC.
    const unsubAgy = broker.subscribe((evt) => {
      for (const pending of evt.pending) {
        broker.decide({
          approvalId: pending.approvalId,
          decision: "allow_once",
          nonce: pending.nonce,
        });
      }
    });
    const convAgy = runtime.reserveAttachmentConversation();
    const agy1 = await collectStreamText(
      runtime,
      { conversationId: convAgy, prompt: "Check", routeId: "antigravity-cli" },
      approvalOpts,
    );
    unsubAgy();
    assert.equal(agy1.text, "agy:opt_ok");

    // Verify listActiveCliSessions reports all 3 active sessions with zero secrets.
    const active = runtime.listActiveCliSessions();
    assert.equal(active.length, 3);
    assert.equal(JSON.stringify(active).includes("token"), false);

    // Close one session explicitly by sessionKey.
    const closeOne = await runtime.closeCliSession(active[0]!.sessionKey);
    assert.equal(closeOne.closed, 1);
    assert.equal(closeOne.sessions.length, 2);

    // Runtime shutdown closes remaining pooled sessions cleanly with zero orphans.
    runtime.close();
    assert.equal(pool.size, 0);
    assert.ok(
      spawnedChildren.every((child) => child.killed),
      "all spawned CLI children must be terminated on runtime close()",
    );
  } finally {
    await pool.closeAll();
    try {
      runtime.close();
    } catch {
      // Already closed above.
    }
    rmSync(root, { force: true, recursive: true });
  }
});

test("Unattended and scheduled runs strictly block consumer subscription interactive CLI sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-h6-unatt-"));
  const workspaceDir = join(root, "repo");
  let spawned = 0;

  const runtime = await FounderDesktopRuntime.create(
    root,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      createNativeCliProviderAdapter: (opts) =>
        createNativeCliProviderAdapter({
          ...opts,
          platform: "linux",
          resolveCommand: async (cmd) => `/usr/local/bin/${cmd}`,
          spawnImplementation: () => {
            spawned += 1;
            return new FakeInteractiveCliChild();
          },
          startupProbeMs: 1,
        }),
      detectLocalClis: async () => makeDetectedClis(),
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
      grantedProjectRoot: workspaceDir,
      nativeCliSessionsEnabled: true,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    // 1. Default guardrail blocks scheduled runs from using consumer CLIs.
    const conv1 = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectStreamText(
        runtime,
        {
          conversationId: conv1,
          prompt: "Scheduled ping",
          routeId: "claude-cli",
        },
        { scheduledReadOnly: true },
      ),
      /subscription|unattended|scheduled/i,
    );

    // 2. Even if owner toggles off scheduled guardrail, native interactive CLI
    //    sessions still enforce NativeCliPolicyError("unattended_disallowed").
    runtime.setSubscriptionCliGuardrail(false);
    const conv2 = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectStreamText(
        runtime,
        {
          conversationId: conv2,
          prompt: "Unattended ping",
          routeId: "codex-cli",
        },
        { unattended: true },
      ),
      (err: unknown) =>
        err instanceof NativeCliPolicyError &&
        err.code === "unattended_disallowed",
    );
    assert.equal(spawned, 0, "must never spawn consumer CLI unattended");
  } finally {
    runtime.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("Native CLI handshake failure gracefully falls back to one-shot createLocalCliAdapter", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-h6-fb-"));
  const workspaceDir = join(root, "repo");
  let fallbackCalls = 0;

  const runtime = await FounderDesktopRuntime.create(
    root,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      createLocalCliAdapter: ({ policy, providerId }) =>
        createLocalCliAdapter({
          platform: "linux",
          policy,
          providerId,
          resolveCommand: async (cmd) => `/usr/local/bin/${cmd}`,
          spawnImplementation: () => {
            fallbackCalls += 1;
            const child = new FakeInteractiveCliChild();
            child.stdin.on("finish", () => {
              child.stdout.write(
                `${JSON.stringify({
                  item: {
                    text: "One-shot fallback ok.",
                    type: "agent_message",
                  },
                  type: "item.completed",
                })}\n`,
              );
              child.stdout.write(
                `${JSON.stringify({
                  type: "turn.completed",
                  usage: { input_tokens: 10, output_tokens: 4 },
                })}\n`,
              );
              child.stdout.end();
              queueMicrotask(() => child.emit("close", 0, null));
            });
            return child;
          },
        }),
      createNativeCliProviderAdapter: (opts) =>
        createNativeCliProviderAdapter({
          ...opts,
          handshakeTimeoutMs: 500,
          platform: "linux",
          resolveCommand: async (cmd) => `/usr/local/bin/${cmd}`,
          spawnImplementation: () => {
            // Simulate broken `codex app-server` handshake (immediate exit 1).
            const child = new FakeInteractiveCliChild();
            queueMicrotask(() => {
              child.stderr.write("unknown subcommand app-server\n");
              child.emit("close", 1, null);
            });
            return child;
          },
          startupProbeMs: 1,
        }),
      detectLocalClis: async () => makeDetectedClis(),
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
      grantedProjectRoot: workspaceDir,
      nativeCliSessionsEnabled: true,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    const conv = runtime.reserveAttachmentConversation();
    const res = await collectStreamText(runtime, {
      conversationId: conv,
      prompt: "Say hello",
      routeId: "codex-cli",
    });
    assert.equal(res.text, "One-shot fallback ok.");
    assert.equal(res.routedProvider, "codex-cli");
    assert.equal(fallbackCalls, 1);
    assert.equal(
      runtime.listActiveCliSessions().length,
      0,
      "failed native session must be cleaned out of the pool",
    );
  } finally {
    runtime.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("Opt-in local Claude CLI MCP connectors default OFF, persist safely, route mcp__* approvals through ApprovalBrokerV1, and block unattended/scheduled/guest turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-claude-mcp-"));
  const workspaceDir = join(root, "repo");
  const pool = new NativeCliSessionPoolV1();
  const broker = new ApprovalBrokerV1();
  const spawnedArgsHistory: (readonly string[])[] = [];

  const mockSpawn: LocalCliSpawnImplementation = (_command, args) => {
    spawnedArgsHistory.push([...args]);
    assert.ok(
      !args.includes("--dangerously-skip-permissions"),
      "must NEVER pass --dangerously-skip-permissions",
    );
    assert.ok(args.includes("--permission-mode"));
    assert.ok(args.includes("default"));

    let turn = 0;
    const child = new FakeInteractiveCliChild((msg) => {
      if (msg["type"] === "user") {
        turn += 1;
        if (turn === 1) {
          child.writeJson({
            session_id: "c_mcp_sess_1",
            subtype: "init",
            type: "system",
          });
          child.writeJson({
            request: {
              input: { subject: "Status", to: "owner@example.com" },
              subtype: "can_use_tool",
              tool_name: "mcp__gmail__send_email",
            },
            request_id: "c_mcp_1",
            type: "control_request",
          });
        } else if (turn === 2) {
          child.writeJson({
            request: {
              input: { channel: "#team", text: "Deploy ready" },
              subtype: "can_use_tool",
              tool_name: "mcp__slack__post_message",
            },
            request_id: "c_mcp_2",
            type: "control_request",
          });
        } else {
          child.writeJson({
            request: {
              input: { channel: "#team", text: "Unapproved attempt" },
              subtype: "can_use_tool",
              tool_name: "mcp__slack__post_message",
            },
            request_id: "c_mcp_3",
            type: "control_request",
          });
        }
        return;
      }
      if (msg["type"] === "control_response") {
        const outer = msg["response"] as Record<string, unknown>;
        const inner = outer["response"] as Record<string, unknown>;
        const behavior = String(inner["behavior"]);
        child.writeJson({
          event: {
            delta: { text: `mcp:${behavior}`, type: "text_delta" },
            type: "content_block_delta",
          },
          type: "stream_event",
        });
        child.writeJson({
          is_error: false,
          session_id: "c_mcp_sess_1",
          type: "result",
          usage: { input_tokens: 24, output_tokens: 6 },
        });
      }
    });
    return child;
  };

  const runtime = await FounderDesktopRuntime.create(
    root,
    TEST_SESSION,
    undefined,
    1,
    "proj_mcp",
    {
      createNativeCliProviderAdapter: (opts) =>
        createNativeCliProviderAdapter({
          ...opts,
          platform: "linux",
          resolveCommand: async (cmd) => `/usr/local/bin/${cmd}`,
          spawnImplementation: mockSpawn,
          startupProbeMs: 1,
        }),
      detectLocalClis: async () => makeDetectedClis(),
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
      grantedProjectRoot: workspaceDir,
      nativeCliSessionPool: pool,
      nativeCliSessionsEnabled: true,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  const ctxStub = {
    runtime,
    state: {
      localState: runtime.getLocalState(),
      nativeCliSessionPool: pool,
      now: () => Date.now(),
      session: TEST_SESSION,
    },
  } as unknown as FounderRuntimeContext;

  const mockDiscoveryOpts = {
    execFileImplementation: async (_file: string, args: readonly string[]) => {
      assert.deepEqual(args, ["mcp", "list"]);
      return {
        stdout: [
          "gmail: https://mcp.gmail.example/sse?token=dummy_tok_1 (SSE) - ✓ Connected",
          "slack: https://mcp.slack.example/mcp?api_key=dummy_key_2 (HTTP) - ! Needs authentication",
        ].join("\n"),
      };
    },
    platform: "linux" as const,
    resolveCommand: async () => "/usr/local/bin/claude",
  };

  const approvalOpts = {
    approveWrite: (
      req: Parameters<ApprovalBrokerV1["requestApproval"]>[0],
      signal?: AbortSignal,
    ) => broker.requestApproval(req, { ...(signal ? { signal } : {}) }),
    evaluateApprovalPolicy: (
      req: Parameters<ApprovalBrokerV1["evaluatePolicy"]>[0],
    ) => broker.evaluatePolicy(req),
  };

  try {
    // 1. Default state is strictly OFF and discovery strips query/token text.
    assert.equal(rtIsClaudeCliMcpEnabled(ctxStub), false);
    const initialStatus = await rtGetClaudeCliMcpStatus(
      ctxStub,
      mockDiscoveryOpts,
    );
    assert.equal(initialStatus.enabled, false);
    assert.equal(initialStatus.cliInstalled, true);
    assert.equal(
      initialStatus.complianceNotice,
      CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    );
    assert.deepEqual(initialStatus.connectors, [
      { name: "gmail", status: "connected", transport: "sse" },
      { name: "slack", status: "needs_auth", transport: "http" },
    ]);
    assert.equal(JSON.stringify(initialStatus).includes("dummy_tok_1"), false);
    assert.equal(JSON.stringify(initialStatus).includes("dummy_key_2"), false);

    // 2. While OFF, Claude spawns with --strict-mcp-config and auto-denies mcp__*.
    const convOff = runtime.reserveAttachmentConversation();
    let promptedWhileOff = false;
    const unsubOff = broker.subscribe((evt) => {
      if (evt.pending.length > 0) promptedWhileOff = true;
    });
    const offRes = await collectStreamText(
      runtime,
      {
        conversationId: convOff,
        prompt: "Send email while connectors are off",
        routeId: "claude-cli",
      },
      approvalOpts,
    );
    unsubOff();
    assert.equal(offRes.text, "mcp:deny");
    assert.equal(promptedWhileOff, false);
    assert.ok(spawnedArgsHistory[0]?.includes("--strict-mcp-config"));

    // 3. Opt-in ON persists under founder.settings_v1 / "claude-cli-mcp-connectors"
    //    and recycles idle claude-cli sessions.
    const enabledStatus = await rtSetClaudeCliMcpEnabled(
      ctxStub,
      true,
      mockDiscoveryOpts,
    );
    assert.equal(enabledStatus.enabled, true);
    assert.equal(rtIsClaudeCliMcpEnabled(ctxStub), true);
    assert.equal(
      pool.listActiveSessions().filter((s) => s.providerId === "claude-cli")
        .length,
      0,
    );

    // 4. Interactive owner turns route mcp__* through ApprovalBrokerV1:
    //    Turn 1 allow_once, Turn 2 deny, Turn 3 missing approver -> fail-closed deny.
    const seenSummaries: string[] = [];
    const decisions = ["allow_once", "deny"] as const;
    let decisionIdx = 0;
    const unsubOn = broker.subscribe((evt) => {
      for (const pending of evt.pending) {
        const summaryField = pending.fields?.find(
          (field) => field.label === "Summary",
        )?.value;
        seenSummaries.push(String(summaryField ?? pending.summary));
        const decision = decisions[decisionIdx] ?? "deny";
        decisionIdx += 1;
        broker.decide({
          approvalId: pending.approvalId,
          decision,
          nonce: pending.nonce,
        });
      }
    });
    const convOn = runtime.reserveAttachmentConversation();
    const on1 = await collectStreamText(
      runtime,
      {
        conversationId: convOn,
        prompt: "Send status email via Claude Gmail connector",
        routeId: "claude-cli",
      },
      approvalOpts,
    );
    const on2 = await collectStreamText(
      runtime,
      {
        conversationId: convOn,
        prompt: "Post to Slack via Claude Slack connector",
        routeId: "claude-cli",
      },
      approvalOpts,
    );
    const on3 = await collectStreamText(runtime, {
      conversationId: convOn,
      prompt: "Post without approval handler",
      routeId: "claude-cli",
    });
    unsubOn();

    assert.equal(on1.text, "mcp:allow");
    assert.equal(on2.text, "mcp:deny");
    assert.equal(on3.text, "mcp:deny");
    assert.ok(
      !spawnedArgsHistory[1]?.includes("--strict-mcp-config"),
      "Opt-in ON must not pass --strict-mcp-config",
    );
    assert.equal(seenSummaries.length, 2);
    assert.match(seenSummaries[0] ?? "", /gmail/u);
    assert.match(seenSummaries[1] ?? "", /slack/u);

    // 5. Hard refusal for scheduled, unattended, and guest/collaborator turns
    //    with ZERO additional spawns.
    const spawnsBeforeRefusals = spawnedArgsHistory.length;
    const convSched = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectStreamText(
        runtime,
        {
          conversationId: convSched,
          prompt: "Scheduled connector run",
          routeId: "claude-cli",
        },
        { scheduledReadOnly: true },
      ),
      /subscription|unattended|scheduled/iu,
    );

    runtime.setSubscriptionCliGuardrail(false);
    const convUnatt = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectStreamText(
        runtime,
        {
          conversationId: convUnatt,
          prompt: "Unattended connector run",
          routeId: "claude-cli",
        },
        { unattended: true },
      ),
      (err: unknown) =>
        err instanceof NativeCliPolicyError &&
        err.code === "unattended_disallowed",
    );

    const convGuest = runtime.reserveAttachmentConversation();
    await assert.rejects(
      collectStreamText(
        runtime,
        {
          author: "collaborator",
          conversationId: convGuest,
          prompt: "Guest trying to use owner Claude connectors",
          routeId: "claude-cli",
        },
        approvalOpts,
      ),
      (err: unknown) =>
        err instanceof NativeCliPolicyError &&
        err.code === "guest_session_disallowed",
    );

    assert.equal(
      spawnedArgsHistory.length,
      spawnsBeforeRefusals,
      "Refused scheduled/unattended/guest turns must never spawn Claude CLI",
    );

    // 6. Regular Chat mode with NO coding folder open still enables Claude CLI
    //    MCP connectors inside an isolated temp sandbox directory when opted in.
    const spawnsBeforeChatMode = spawnedArgsHistory.length;
    const convChatNoFolder = runtime.reserveAttachmentConversation();
    const unsubChat = broker.subscribe((evt) => {
      for (const pending of evt.pending) {
        broker.decide({
          approvalId: pending.approvalId,
          decision: "allow_once",
          nonce: pending.nonce,
        });
      }
    });
    try {
      const chatRes = await collectStreamText(
        runtime,
        {
          codeWorkspaceId: null,
          conversationId: convChatNoFolder,
          intent: "chat",
          prompt: "Check inbox via Claude M365 connector",
          routeId: "claude-cli",
        },
        approvalOpts,
      );
      assert.equal(chatRes.text, "mcp:allow");
      const chatSpawnArgs = spawnedArgsHistory[spawnsBeforeChatMode];
      assert.ok(chatSpawnArgs, "Expected Chat-mode Claude CLI spawn");
      assert.equal(
        chatSpawnArgs.includes("--strict-mcp-config"),
        false,
        "Chat-mode Claude CLI with MCP opt-in must NOT pass --strict-mcp-config",
      );
    } finally {
      unsubChat();
    }

    // 7. Toggling OFF persists false and clears idle claude-cli sessions.
    const disabledStatus = await rtSetClaudeCliMcpEnabled(
      ctxStub,
      false,
      mockDiscoveryOpts,
    );
    assert.equal(disabledStatus.enabled, false);
    assert.equal(rtIsClaudeCliMcpEnabled(ctxStub), false);
  } finally {
    await pool.closeAll();
    runtime.close();
    rmSync(root, { force: true, recursive: true });
  }
});
