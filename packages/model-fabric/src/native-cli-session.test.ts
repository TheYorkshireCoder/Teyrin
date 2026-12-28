import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  MODEL_CONTRACT_VERSION,
  MODEL_EXECUTION_V2_CONTRACT_VERSION,
  type ModelEvent,
  type ModelExecutionPolicyV2,
  type ModelRequest,
} from "@teyrin/contracts";

import {
  AgyAcpSessionAdapterV1,
  CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
  ClaudeStreamJsonSessionAdapterV1,
  CodexAppServerSessionAdapterV1,
  LOCAL_CLI_PROVIDER_IDS,
  NativeCliPolicyError,
  NativeCliSessionPoolV1,
  OPENCODE_CLI_PROVIDER_ID,
  OpenCodeSessionAdapterV1,
  nativeCliContainmentInvocation,
  nativeCliSeatbeltProfile,
  assertNativeCliSessionPolicy,
  buildNativeCliSessionEnv,
  createNativeCliProviderAdapter,
  createNativeCliSessionAdapter,
  detectInstalledLocalClis,
  detectOpenCodeCli,
  evaluateNativeCliApproval,
  listLocalClaudeCliMcpConnectors,
  parseClaudeMcpListOutput,
  parseClaudeMcpToolName,
  validateNativeCliWorkspaceRoot,
  type LocalCliChildProcess,
  type LocalCliSpawnImplementation,
  type NativeCliApprovalRequestV1,
  type NativeCliSessionEventV1,
  type NativeCliSessionProviderIdV1,
} from "./index.js";

class FakeInteractiveChild
  extends EventEmitter
  implements LocalCliChildProcess
{
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 51515;
  killed = false;
  readonly receivedLines: string[] = [];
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
        this.receivedLines.push(cleaned);
        try {
          const parsed = JSON.parse(cleaned) as unknown;
          if (typeof parsed === "object" && parsed !== null) {
            const record = parsed as Record<string, unknown>;
            this.receivedJson.push(record);
            this.#onJsonLine?.(record);
          }
        } catch {
          // Ignore non-JSON stdin lines (e.g. one-shot fallback).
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

function makePolicy(
  id: NativeCliSessionProviderIdV1,
  endpoint: string,
  permittedModels: readonly string[],
  acceptedClassifications: readonly (
    "confidential" | "internal" | "public" | "restricted"
  )[] = ["internal", "public"],
): ModelExecutionPolicyV2 {
  return {
    contractVersion: MODEL_EXECUTION_V2_CONTRACT_VERSION,
    dataPolicy: {
      allowedClassifications: acceptedClassifications,
      allowedResidencies: ["global"],
      localOnly: false,
      zeroRetentionRequired: false,
    },
    endpointProfile: {
      dataHandling: {
        acceptedClassifications,
        local: false,
        residencies: ["global"],
        zeroRetention: false,
      },
      endpoint,
      id,
      kind: "approved_provider",
      permittedModels,
      trustPolicy: "approved",
    },
    limits: {
      maxBytes: 1_000_000,
      maxChunks: 1_000,
      maxCompletionTokens: 4_096,
      maxEventBytes: 100_000,
      maxLineBytes: 100_000,
      maxPromptTokens: 64_000,
      timeoutMs: 10_000,
    },
  };
}

function makeRequest(
  model: string,
  prompt: string,
  options?: {
    readonly classification?:
      "confidential" | "internal" | "public" | "restricted";
    readonly id?: string;
    readonly taskId?: string;
  },
): ModelRequest {
  const classification = options?.classification ?? "internal";
  return {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: options?.id ?? "req_native_1",
    messages: [
      {
        content: [{ text: "Be concise.", type: "text" }],
        id: "msg_sys",
        role: "system",
        sourceTrust: "system",
      },
      {
        content: [{ text: prompt, type: "text" }],
        id: "msg_user",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model,
    requirements: {
      dataClassifications: [classification],
      effectiveDataClassification: classification,
      minContextTokens: 1,
    },
    role: "reasoner",
    taskId: options?.taskId ?? "task_native_1",
  };
}

async function collectEvents<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) {
    out.push(item);
  }
  return out;
}

test("detectInstalledLocalClis populates nativeSessionProtocol metadata while keeping LOCAL_CLI_PROVIDER_IDS backwards-compatible, and detectOpenCodeCli reports opencode-acp", async () => {
  const mockSpawn: LocalCliSpawnImplementation = (command, args) => {
    const child = new FakeInteractiveChild();
    queueMicrotask(() => {
      if (command === "which" && args[0] === "claude") {
        child.stdout.end("/usr/local/bin/claude\n");
        child.emit("close", 0, null);
        return;
      }
      if (command === "which" && args[0] === "codex") {
        child.stdout.end("/usr/local/bin/codex\n");
        child.emit("close", 0, null);
        return;
      }
      if (command === "which" && args[0] === "agy") {
        child.stdout.end("/usr/local/bin/agy\n");
        child.emit("close", 0, null);
        return;
      }
      if (command === "which" && args[0] === "gemini") {
        child.emit("close", 1, null);
        return;
      }
      if (command === "which" && args[0] === "opencode") {
        child.stdout.end("/usr/local/bin/opencode\n");
        child.emit("close", 0, null);
        return;
      }
      if (command === "/usr/local/bin/opencode" && args[0] === "--version") {
        child.stdout.end("opencode 0.4.2\n");
        child.emit("close", 0, null);
        return;
      }
      if (args[0] === "--version") {
        child.stdout.end("1.0.0\n");
        child.emit("close", 0, null);
        return;
      }
      child.emit("close", 1, null);
    });
    return child;
  };

  const detected = await detectInstalledLocalClis({
    platform: "linux",
    spawnImplementation: mockSpawn,
  });

  assert.deepEqual(
    detected.map((d) => d.id),
    [...LOCAL_CLI_PROVIDER_IDS],
  );
  assert.equal(
    detected.find((d) => d.id === "claude-cli")?.nativeSessionProtocol,
    "claude-stream-json",
  );
  assert.equal(
    detected.find((d) => d.id === "claude-cli")?.supportsNativeSession,
    true,
  );
  assert.equal(
    detected.find((d) => d.id === "codex-cli")?.nativeSessionProtocol,
    "codex-app-server",
  );
  assert.equal(
    detected.find((d) => d.id === "antigravity-cli")?.nativeSessionProtocol,
    "acp-stdio",
  );
  assert.equal(
    detected.find((d) => d.id === "gemini-cli")?.nativeSessionProtocol,
    undefined,
  );
  assert.equal(
    detected.find((d) => d.id === "gemini-cli")?.supportsNativeSession,
    false,
  );

  const opencode = await detectOpenCodeCli({
    platform: "linux",
    spawnImplementation: mockSpawn,
  });
  assert.equal(opencode.id, OPENCODE_CLI_PROVIDER_ID);
  assert.equal(opencode.installed, true);
  assert.equal(opencode.version, "opencode 0.4.2");
  assert.equal(opencode.nativeSessionProtocol, "opencode-acp");
  assert.equal(opencode.supportsNativeSession, true);

  const missingOpenCode = await detectOpenCodeCli({
    platform: "linux",
    spawnImplementation: () => {
      const child = new FakeInteractiveChild();
      queueMicrotask(() => child.emit("close", 1, null));
      return child;
    },
  });
  assert.equal(missingOpenCode.installed, false);
  assert.equal(missingOpenCode.nativeSessionProtocol, "opencode-acp");
});

test("ClaudeStreamJsonSessionAdapterV1 reuses one live process across turns, reports cache tokens, and intercepts control_request approvals (allow, deny, default-deny)", async () => {
  let spawnCount = 0;
  let capturedArgs: readonly string[] = [];
  let capturedCwd: string | undefined;
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  let childRef: FakeInteractiveChild | undefined;
  let turnIndex = 0;
  const controlResponses: Record<string, unknown>[] = [];

  const spawnImpl: LocalCliSpawnImplementation = (_command, args, opts) => {
    spawnCount += 1;
    capturedArgs = [...args];
    capturedCwd = opts.cwd;
    capturedEnv = opts.env;

    const child = new FakeInteractiveChild((msg) => {
      if (msg["type"] === "user") {
        turnIndex += 1;
        if (turnIndex === 1) {
          child.writeJson({
            session_id: "sess_claude_01",
            subtype: "init",
            type: "system",
          });
          child.writeJson({
            event: {
              delta: { thinking: "Planning fix.", type: "thinking_delta" },
              type: "content_block_delta",
            },
            type: "stream_event",
          });
          // Request tool permission from Teyrin's approval broker.
          child.writeJson({
            request: {
              input: { command: "pnpm test" },
              subtype: "can_use_tool",
              tool_name: "Bash",
            },
            request_id: "perm_1",
            type: "control_request",
          });
          return;
        }
        if (turnIndex === 2) {
          // Request permission that will be denied.
          child.writeJson({
            request: {
              input: { file_path: "/workspace/repo/secret.txt" },
              subtype: "can_use_tool",
              tool_name: "Edit",
            },
            request_id: "perm_2",
            type: "control_request",
          });
          return;
        }
        if (turnIndex === 3) {
          // Turn 3 with NO approval callback -> must fail-closed deny!
          child.writeJson({
            request: {
              input: { command: "rm -rf ." },
              subtype: "can_use_tool",
              tool_name: "Bash",
            },
            request_id: "perm_3",
            type: "control_request",
          });
        }
        return;
      }

      if (msg["type"] === "control_response") {
        controlResponses.push(msg);
        const outer = msg["response"] as Record<string, unknown>;
        const reqId = outer["request_id"];
        const inner = outer["response"] as Record<string, unknown>;
        const behavior = inner["behavior"];

        if (reqId === "perm_1") {
          child.writeJson({
            event: {
              delta: {
                text: behavior === "allow" ? "Tests passed." : "Blocked.",
                type: "text_delta",
              },
              type: "content_block_delta",
            },
            type: "stream_event",
          });
          child.writeJson({
            is_error: false,
            session_id: "sess_claude_01",
            type: "result",
            usage: {
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 0,
              input_tokens: 50,
              output_tokens: 12,
            },
          });
        } else if (reqId === "perm_2") {
          child.writeJson({
            event: {
              delta: {
                text: `Edit ${String(behavior)}.`,
                type: "text_delta",
              },
              type: "content_block_delta",
            },
            type: "stream_event",
          });
          child.writeJson({
            is_error: false,
            session_id: "sess_claude_01",
            type: "result",
            usage: {
              cache_read_input_tokens: 240,
              input_tokens: 20,
              output_tokens: 8,
            },
          });
        } else if (reqId === "perm_3") {
          child.writeJson({
            event: {
              delta: {
                text: `Command ${String(behavior)}.`,
                type: "text_delta",
              },
              type: "content_block_delta",
            },
            type: "stream_event",
          });
          child.writeJson({
            is_error: false,
            session_id: "sess_claude_01",
            type: "result",
            usage: {
              cache_read_input_tokens: 260,
              input_tokens: 15,
              output_tokens: 6,
            },
          });
        }
      }
    });
    childRef = child;
    return child;
  };

  const adapter = new ClaudeStreamJsonSessionAdapterV1({
    env: {
      ANTHROPIC_API_KEY: "dummy-short",
      CLAUDE_CONFIG_DIR: "/home/owner/.claude",
      HOME: "/home/owner",
      OPENAI_API_KEY: "dummy-short",
      PATH: "/usr/bin",
      TEYRIN_SECRET: "dummy-short",
    },
    model: "sonnet",
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: spawnImpl,
    startupProbeMs: 5,
    workspaceRoot: "/workspace/repo",
  });

  const seenRequests: NativeCliApprovalRequestV1[] = [];
  const turn1 = await collectEvents(
    adapter.sendTurn({
      onApprovalRequest: async (req) => {
        seenRequests.push(req);
        return { approved: true, scope: "once" };
      },
      prompt: "Run the test suite",
    }),
  );

  const turn2 = await collectEvents(
    adapter.sendTurn({
      onApprovalRequest: async (req) => {
        seenRequests.push(req);
        return { approved: false, reason: "Owner declined edit." };
      },
      prompt: "Edit secret.txt",
    }),
  );

  // Turn 3 omits onApprovalRequest -> must fail-closed deny!
  const turn3 = await collectEvents(
    adapter.sendTurn({
      prompt: "Delete everything",
    }),
  );

  assert.equal(spawnCount, 1, "All 3 turns must reuse one live Claude process");
  assert.equal(capturedCwd, "/workspace/repo");
  assert.ok(capturedArgs.includes("--print"));
  assert.ok(capturedArgs.includes("--input-format"));
  assert.ok(capturedArgs.includes("--output-format"));
  assert.ok(capturedArgs.includes("stream-json"));
  assert.ok(capturedArgs.includes("--verbose"));
  assert.ok(capturedArgs.includes("--permission-mode"));
  assert.ok(capturedArgs.includes("default"));
  assert.ok(capturedArgs.includes("--model"));
  assert.ok(capturedArgs.includes("sonnet"));
  assert.ok(
    !capturedArgs.includes("--dangerously-skip-permissions"),
    "Must NEVER pass --dangerously-skip-permissions",
  );

  // Scrubbed env verification
  assert.equal(capturedEnv?.["ANTHROPIC_API_KEY"], undefined);
  assert.equal(capturedEnv?.["OPENAI_API_KEY"], undefined);
  assert.equal(capturedEnv?.["TEYRIN_SECRET"], undefined);
  assert.equal(capturedEnv?.["CLAUDE_CONFIG_DIR"], "/home/owner/.claude");

  // Turn 1 assertions
  const t1Complete = turn1.find((e) => e.type === "turn.completed");
  assert.ok(t1Complete && t1Complete.type === "turn.completed");
  assert.equal(t1Complete.sessionId, "sess_claude_01");
  assert.equal(t1Complete.text, "Tests passed.");
  assert.equal(t1Complete.thinking, "Planning fix.");
  assert.equal(t1Complete.usage.cacheCreationTokens, 200);

  // Turn 2 assertions (cached prompt tokens + deny)
  const t2Complete = turn2.find((e) => e.type === "turn.completed");
  assert.ok(t2Complete && t2Complete.type === "turn.completed");
  assert.equal(t2Complete.text, "Edit deny.");
  assert.equal(t2Complete.usage.cacheReadTokens, 240);

  // Turn 3 assertions (fail-closed default deny)
  const t3Complete = turn3.find((e) => e.type === "turn.completed");
  assert.ok(t3Complete && t3Complete.type === "turn.completed");
  assert.equal(t3Complete.text, "Command deny.");
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0]?.command, "pnpm test");
  assert.deepEqual(seenRequests[1]?.filePaths, ["/workspace/repo/secret.txt"]);

  assert.equal(controlResponses.length, 3);
  const resp3Inner = (
    controlResponses[2]?.["response"] as Record<string, unknown>
  )?.["response"] as Record<string, unknown>;
  assert.equal(resp3Inner?.["behavior"], "deny");

  // Abort during a turn sends interrupt control frame and kills cleanly
  const abortController = new AbortController();
  const abortSpawn: LocalCliSpawnImplementation = () => {
    const child = new FakeInteractiveChild((msg) => {
      if (msg["type"] === "user") {
        setTimeout(() => abortController.abort(new Error("User stop")), 10);
      }
    });
    childRef = child;
    return child;
  };
  const abortAdapter = new ClaudeStreamJsonSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: abortSpawn,
    startupProbeMs: 5,
    workspaceRoot: "/workspace/repo",
  });
  await assert.rejects(
    () =>
      collectEvents(
        abortAdapter.sendTurn({
          prompt: "Hang forever",
          signal: abortController.signal,
        }),
      ),
    /User stop/u,
  );
  assert.equal(childRef?.killed, true);
  assert.ok(
    childRef?.receivedJson.some(
      (m) =>
        m["type"] === "control_request" &&
        (m["request"] as Record<string, unknown> | undefined)?.["subtype"] ===
          "interrupt",
    ),
  );

  await adapter.close();
  await abortAdapter.close();
});

test("CodexAppServerSessionAdapterV1 runs initialize -> thread/start -> turn/start, intercepts command/file approvals, supports thread/resume, and sends turn/interrupt on abort", async () => {
  const methodsSeen: string[] = [];
  let spawnedArgs: readonly string[] = [];
  let turnCounter = 0;
  let lastChild: FakeInteractiveChild | undefined;
  const approvalReplies: Record<string, unknown>[] = [];

  const spawnImpl: LocalCliSpawnImplementation = (_command, args) => {
    spawnedArgs = [...args];
    const child = new FakeInteractiveChild((msg) => {
      if (typeof msg["method"] === "string") {
        const method = msg["method"];
        methodsSeen.push(method);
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
            result: { thread: { id: "thr_codex_99" } },
          });
          return;
        }
        if (method === "thread/resume") {
          const params = msg["params"] as Record<string, unknown>;
          child.writeJson({
            id,
            jsonrpc: "2.0",
            result: { thread: { id: params["threadId"] } },
          });
          return;
        }
        if (method === "turn/start") {
          turnCounter += 1;
          const turnId = `turn_${turnCounter}`;
          child.writeJson({
            id,
            jsonrpc: "2.0",
            result: { turn: { id: turnId } },
          });
          if (turnCounter === 1) {
            child.writeJson({
              jsonrpc: "2.0",
              method: "item/reasoning/delta",
              params: { delta: "Inspecting workspace." },
            });
            child.writeJson({
              id: 901,
              jsonrpc: "2.0",
              method: "item/commandExecution/requestApproval",
              params: { command: "pnpm typecheck", cwd: "/workspace/app" },
            });
          } else if (turnCounter === 2) {
            child.writeJson({
              id: 902,
              jsonrpc: "2.0",
              method: "item/fileChange/requestApproval",
              params: { files: ["src/index.ts"] },
            });
          } else if (turnCounter === 3) {
            // Turn 3 stays open for abort/interrupt test.
          }
        }
        return;
      }

      // Response from client to server-initiated approval request.
      if (msg["id"] === 901) {
        approvalReplies.push(msg);
        const result = msg["result"] as Record<string, unknown>;
        child.writeJson({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { delta: `Cmd:${String(result["decision"])}` },
        });
        child.writeJson({
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            tokenUsage: {
              last: {
                cachedInputTokens: 120,
                inputTokens: 300,
                outputTokens: 45,
              },
            },
          },
        });
        child.writeJson({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { turn: { id: "turn_1", status: "completed" } },
        });
      } else if (msg["id"] === 902) {
        approvalReplies.push(msg);
        const result = msg["result"] as Record<string, unknown>;
        child.writeJson({
          jsonrpc: "2.0",
          method: "item/agentMessage/delta",
          params: { delta: `File:${String(result["decision"])}` },
        });
        child.writeJson({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            turn: { id: "turn_2", status: "completed" },
            usage: {
              cachedInputTokens: 310,
              inputTokens: 340,
              outputTokens: 20,
            },
          },
        });
      }
    });
    lastChild = child;
    return child;
  };

  const adapter = new CodexAppServerSessionAdapterV1({
    model: "gpt-6.2-sol",
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/codex",
    sandboxMode: "workspace-write",
    spawnImplementation: spawnImpl,
    workspaceRoot: "/workspace/app",
  });

  const turn1 = await collectEvents(
    adapter.sendTurn({
      onApprovalRequest: async (req) => {
        assert.equal(req.providerId, "codex-cli");
        assert.equal(req.protocol, "codex-app-server");
        assert.equal(req.toolName, "commandExecution");
        assert.equal(req.command, "pnpm typecheck");
        return { approved: true, scope: "session" };
      },
      prompt: "Check types",
    }),
  );

  // Turn 2 omits approval callback -> must fail-closed to "decline"
  const turn2 = await collectEvents(
    adapter.sendTurn({
      prompt: "Modify index.ts",
    }),
  );

  assert.equal(spawnedArgs[0], "app-server");
  assert.ok(spawnedArgs.includes('approval_policy="on-request"'));
  assert.ok(spawnedArgs.includes('sandbox_mode="workspace-write"'));
  assert.ok(!spawnedArgs.some((a) => a.includes("dangerously")));
  assert.deepEqual(methodsSeen, [
    "initialize",
    "initialized",
    "thread/start",
    "turn/start",
    "turn/start",
  ]);

  const t1Done = turn1.find((e) => e.type === "turn.completed");
  assert.ok(t1Done && t1Done.type === "turn.completed");
  assert.equal(t1Done.threadId, "thr_codex_99");
  assert.equal(t1Done.thinking, "Inspecting workspace.");
  assert.equal(t1Done.text, "Cmd:acceptForSession");
  assert.equal(t1Done.usage.cacheReadTokens, 120);

  const t2Done = turn2.find((e) => e.type === "turn.completed");
  assert.ok(t2Done && t2Done.type === "turn.completed");
  assert.equal(t2Done.text, "File:decline");
  assert.equal(t2Done.usage.cacheReadTokens, 310);

  // Abort turn 3 -> must send turn/interrupt
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("Stop Codex")), 15);
  await assert.rejects(
    () =>
      collectEvents(
        adapter.sendTurn({ prompt: "Long task", signal: ac.signal }),
      ),
    /Stop Codex/u,
  );
  assert.ok(
    lastChild?.receivedJson.some(
      (m) =>
        m["method"] === "turn/interrupt" &&
        (m["params"] as Record<string, unknown>)["threadId"] === "thr_codex_99",
    ),
    "Aborting Codex turn must emit turn/interrupt",
  );

  await adapter.close();

  // Verify thread/resume path when resumeThreadId is supplied
  const resumedMethods: string[] = [];
  const resumeAdapter = new CodexAppServerSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/codex",
    resumeThreadId: "thr_existing_77",
    spawnImplementation: () => {
      const c = new FakeInteractiveChild((msg) => {
        if (typeof msg["method"] === "string") {
          resumedMethods.push(msg["method"]);
        }
        if (msg["method"] === "initialize") {
          c.writeJson({ id: msg["id"], jsonrpc: "2.0", result: {} });
        } else if (msg["method"] === "thread/resume") {
          c.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { thread: { id: "thr_existing_77" } },
          });
        }
      });
      return c;
    },
    workspaceRoot: "/workspace/app",
  });
  await resumeAdapter.start();
  assert.ok(resumedMethods.includes("thread/resume"));
  assert.equal(resumeAdapter.getSnapshot().threadId, "thr_existing_77");
  await resumeAdapter.close();
  assert.equal(approvalReplies.length, 2);
});

test("AgyAcpSessionAdapterV1 runs ACP initialize -> session/new -> session/prompt, intercepts session/request_permission, and sends session/cancel on abort", async () => {
  let spawnedArgs: readonly string[] = [];
  let childRef: FakeInteractiveChild | undefined;
  let promptCalls = 0;

  const spawnImpl: LocalCliSpawnImplementation = (_command, args) => {
    spawnedArgs = [...args];
    const child = new FakeInteractiveChild((msg) => {
      const method = msg["method"];
      const id = msg["id"];
      if (method === "initialize") {
        child.writeJson({
          id,
          jsonrpc: "2.0",
          result: { protocolVersion: 1 },
        });
        return;
      }
      if (method === "session/new") {
        child.writeJson({
          id,
          jsonrpc: "2.0",
          result: { sessionId: "acp_agy_01" },
        });
        return;
      }
      if (method === "session/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) {
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_agy_01",
              update: {
                content: { text: "Checking files.", type: "text" },
                sessionUpdate: "agent_thought_chunk",
              },
            },
          });
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_agy_01",
              update: {
                kind: "execute",
                sessionUpdate: "tool_call",
                status: "started",
                title: "Run unit tests",
                toolCallId: "tc_1",
              },
            },
          });
          // Ask Teyrin for permission via ACP session/request_permission
          child.writeJson({
            id: 501,
            jsonrpc: "2.0",
            method: "session/request_permission",
            params: {
              options: [
                {
                  kind: "allow_once",
                  name: "Allow once",
                  optionId: "opt_allow",
                },
                {
                  kind: "reject_once",
                  name: "Reject once",
                  optionId: "opt_deny",
                },
              ],
              sessionId: "acp_agy_01",
              toolCall: {
                kind: "execute",
                locations: [{ path: "/workspace/app/package.json" }],
                rawInput: { command: "pnpm test" },
                title: "Run pnpm test",
                toolCallId: "tc_1",
              },
            },
          });
          // Store pending prompt rpc id on child
          (child as unknown as { pendingPromptId?: unknown }).pendingPromptId =
            id;
        } else if (promptCalls === 2) {
          // Second turn requests permission with NO callback -> must select opt_deny!
          child.writeJson({
            id: 502,
            jsonrpc: "2.0",
            method: "session/request_permission",
            params: {
              options: [
                {
                  kind: "allow_once",
                  name: "Allow once",
                  optionId: "opt_allow",
                },
                {
                  kind: "reject_once",
                  name: "Reject once",
                  optionId: "opt_deny",
                },
              ],
              sessionId: "acp_agy_01",
              toolCall: {
                kind: "edit",
                title: "Write file",
                toolCallId: "tc_2",
              },
            },
          });
          (child as unknown as { pendingPromptId?: unknown }).pendingPromptId =
            id;
        }
        // Prompt 3 stays open to test session/cancel
        return;
      }

      if (msg["id"] === 501 || msg["id"] === 502) {
        const result = msg["result"] as Record<string, unknown>;
        const outcome = result["outcome"] as Record<string, unknown>;
        const chosen = String(outcome["optionId"]);
        child.writeJson({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_agy_01",
            update: {
              content: { text: `ACP:${chosen}`, type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        });
        const pendingId = (child as unknown as { pendingPromptId?: unknown })
          .pendingPromptId;
        child.writeJson({
          id: pendingId,
          jsonrpc: "2.0",
          result: {
            stopReason: "end_turn",
            usage: { cacheReadTokens: 88, inputTokens: 150, outputTokens: 14 },
          },
        });
      }
    });
    childRef = child;
    return child;
  };

  const adapter = new AgyAcpSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/agy",
    spawnImplementation: spawnImpl,
    workspaceRoot: "/workspace/app",
  });

  const turn1 = await collectEvents(
    adapter.sendTurn({
      onApprovalRequest: async (req) => {
        assert.equal(req.providerId, "antigravity-cli");
        assert.equal(req.protocol, "acp-stdio");
        assert.equal(req.command, "pnpm test");
        assert.deepEqual(req.filePaths, ["/workspace/app/package.json"]);
        return { approved: true, scope: "once" };
      },
      prompt: "Run tests",
    }),
  );

  // Turn 2 without callback -> fail-closed reject_once ("opt_deny")
  const turn2 = await collectEvents(
    adapter.sendTurn({
      prompt: "Edit file",
    }),
  );

  assert.deepEqual(spawnedArgs, [
    "acp",
    "--stdio",
    "--sandbox",
    "--add-dir",
    "/workspace/app",
  ]);
  assert.ok(!spawnedArgs.includes("--dangerously-skip-permissions"));

  assert.ok(turn1.some((e) => e.type === "tool.activity"));
  const t1Done = turn1.find((e) => e.type === "turn.completed");
  assert.ok(t1Done && t1Done.type === "turn.completed");
  assert.equal(t1Done.sessionId, "acp_agy_01");
  assert.equal(t1Done.thinking, "Checking files.");
  assert.equal(t1Done.text, "ACP:opt_allow");
  assert.equal(t1Done.usage.cacheReadTokens, 88);

  const t2Done = turn2.find((e) => e.type === "turn.completed");
  assert.ok(t2Done && t2Done.type === "turn.completed");
  assert.equal(t2Done.text, "ACP:opt_deny");

  // Turn 3 abort sends session/cancel
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("Cancel ACP")), 15);
  await assert.rejects(
    () =>
      collectEvents(
        adapter.sendTurn({ prompt: "Stuck prompt", signal: ac.signal }),
      ),
    /Cancel ACP/u,
  );
  assert.ok(
    childRef?.receivedJson.some(
      (m) =>
        m["method"] === "session/cancel" &&
        (m["params"] as Record<string, unknown>)["sessionId"] === "acp_agy_01",
    ),
    "Aborting ACP turn must emit session/cancel",
  );

  await adapter.close();
});

test("OpenCodeSessionAdapterV1 speaks opencode acp and enforces allowUnattended opt-in", async () => {
  // Default: unattended rejected even for OpenCode
  assert.throws(
    () =>
      new OpenCodeSessionAdapterV1({
        platform: "linux",
        spawnImplementation: () => new FakeInteractiveChild(),
        unattended: true,
        workspaceRoot: "/workspace/bench",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "unattended_disallowed",
  );

  let spawnedArgs: readonly string[] = [];
  const adapter = new OpenCodeSessionAdapterV1({
    allowUnattended: true,
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/opencode",
    spawnImplementation: (_cmd, args) => {
      spawnedArgs = [...args];
      const child = new FakeInteractiveChild((msg) => {
        if (msg["method"] === "initialize") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { protocolVersion: 1 },
          });
        } else if (msg["method"] === "session/new") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { sessionId: "oc_bench_01" },
          });
        } else if (msg["method"] === "session/prompt") {
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "oc_bench_01",
              update: {
                content: { text: "OpenCode benchmark OK.", type: "text" },
                sessionUpdate: "agent_message_chunk",
              },
            },
          });
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 60, outputTokens: 10 },
            },
          });
        }
      });
      return child;
    },
    unattended: true,
    workspaceRoot: "/workspace/bench",
  });

  const events = await collectEvents(
    adapter.sendTurn({ prompt: "Run benchmark task", unattended: true }),
  );
  assert.deepEqual(spawnedArgs, ["acp"]);
  const done = events.find((e) => e.type === "turn.completed");
  assert.ok(done && done.type === "turn.completed");
  assert.equal(done.sessionId, "oc_bench_01");
  assert.equal(done.text, "OpenCode benchmark OK.");
  await adapter.close();
});

test("security guardrails: consumer subscription CLIs reject unattended mode even with allowUnattended:true, workspaceRoot rejects invalid paths, env strips secrets, and approval fails closed on timeout", async () => {
  for (const providerId of LOCAL_CLI_PROVIDER_IDS) {
    assert.throws(
      () =>
        assertNativeCliSessionPolicy({
          allowUnattended: true,
          providerId,
          unattended: true,
        }),
      (err: unknown) =>
        err instanceof NativeCliPolicyError &&
        err.code === "unattended_disallowed",
      `${providerId} must NEVER run unattended`,
    );
  }

  assert.throws(
    () => validateNativeCliWorkspaceRoot("relative/path"),
    (err: unknown) =>
      err instanceof NativeCliPolicyError && err.code === "invalid_workspace",
  );
  assert.throws(
    () => validateNativeCliWorkspaceRoot("/bad\0path"),
    (err: unknown) =>
      err instanceof NativeCliPolicyError && err.code === "invalid_workspace",
  );
  assert.equal(
    validateNativeCliWorkspaceRoot("/workspace/ok"),
    "/workspace/ok",
  );

  const scrubbed = buildNativeCliSessionEnv(
    {
      ANTHROPIC_API_KEY: "dummy-short",
      AWS_SECRET_ACCESS_KEY: "dummy-short",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      DEEPSEEK_API_KEY: "dummy-short",
      GITHUB_TOKEN: "dummy-short",
      HOME: "/home/u",
      OPENCODE_CONFIG_DIR: "/home/u/.opencode",
      OPENAI_API_KEY: "dummy-short",
      PATH: "/usr/bin",
      TEYRIN_API_KEY: "dummy-short",
    },
    "linux",
  );
  assert.equal(scrubbed["ANTHROPIC_API_KEY"], undefined);
  assert.equal(scrubbed["OPENAI_API_KEY"], undefined);
  assert.equal(scrubbed["DEEPSEEK_API_KEY"], undefined);
  assert.equal(scrubbed["GITHUB_TOKEN"], undefined);
  assert.equal(scrubbed["AWS_SECRET_ACCESS_KEY"], undefined);
  assert.equal(scrubbed["TEYRIN_API_KEY"], undefined);
  assert.equal(scrubbed["HOME"], "/home/u");
  assert.equal(scrubbed["CLAUDE_CONFIG_DIR"], "/home/u/.claude");
  assert.equal(scrubbed["OPENCODE_CONFIG_DIR"], "/home/u/.opencode");

  // Approval timeout fails closed
  const timedOutDecision = await evaluateNativeCliApproval(
    {
      protocol: "acp-stdio",
      providerId: "antigravity-cli",
      rawParams: {},
      requestId: "req_timeout",
      summary: "Run slow tool",
      toolName: "execute",
    },
    async () => new Promise(() => undefined),
    undefined,
    20,
  );
  assert.equal(timedOutDecision.approved, false);
  assert.match(timedOutDecision.reason ?? "", /timed out/iu);
});

test("NativeCliSessionPoolV1 reuses sessions per key, enforces maxConcurrentSessions, evicts idle sessions by TTL, hides secrets in listActiveSessions, and closes all cleanly", async () => {
  let fakeNow = 1_000_000;
  const spawnedChildren: FakeInteractiveChild[] = [];
  const spawnImpl: LocalCliSpawnImplementation = () => {
    const c = new FakeInteractiveChild((msg) => {
      if (msg["method"] === "initialize") {
        c.writeJson({
          id: msg["id"],
          jsonrpc: "2.0",
          result: { protocolVersion: 1 },
        });
      } else if (msg["method"] === "session/new") {
        c.writeJson({
          id: msg["id"],
          jsonrpc: "2.0",
          result: { sessionId: `acp_${spawnedChildren.length}` },
        });
      }
    });
    spawnedChildren.push(c);
    return c;
  };

  const pool = new NativeCliSessionPoolV1({
    idleTtlMs: 60_000,
    maxConcurrentSessions: 2,
    now: () => fakeNow,
  });

  const s1a = await pool.getOrCreateSession(
    {
      conversationId: "conv_1",
      providerId: "antigravity-cli",
      workspaceRoot: "/workspace/a",
    },
    {
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/agy",
      spawnImplementation: spawnImpl,
    },
  );
  assert.equal(s1a.reused, false);
  await s1a.adapter.start();

  const s1b = await pool.getOrCreateSession(
    {
      conversationId: "conv_1",
      providerId: "antigravity-cli",
      workspaceRoot: "/workspace/a",
    },
    {
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/agy",
      spawnImplementation: spawnImpl,
    },
  );
  assert.equal(s1b.reused, true);
  assert.equal(s1b.adapter, s1a.adapter);

  fakeNow += 10_000;
  const s2 = await pool.getOrCreateSession(
    {
      conversationId: "conv_2",
      providerId: "antigravity-cli",
      workspaceRoot: "/workspace/b",
    },
    {
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/agy",
      spawnImplementation: spawnImpl,
    },
  );
  await s2.adapter.start();
  assert.equal(pool.size, 2);

  // Adding a 3rd session evicts oldest idle session (conv_1)
  fakeNow += 5_000;
  const s3 = await pool.getOrCreateSession(
    {
      conversationId: "conv_3",
      providerId: "antigravity-cli",
      workspaceRoot: "/workspace/c",
    },
    {
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/agy",
      spawnImplementation: spawnImpl,
    },
  );
  await s3.adapter.start();
  assert.equal(pool.size, 2);
  assert.equal(spawnedChildren[0]?.killed, true);

  const active = pool.listActiveSessions();
  assert.equal(active.length, 2);
  const serialised = JSON.stringify(active);
  assert.ok(!serialised.includes("apiKey") && !serialised.includes("token"));

  // Advance clock past idle TTL -> evictIdleSessions closes remaining sessions
  fakeNow += 120_000;
  const evictedCount = await pool.evictIdleSessions();
  assert.equal(evictedCount, 2);
  assert.equal(pool.size, 0);
  assert.equal(spawnedChildren[1]?.killed, true);
  assert.equal(spawnedChildren[2]?.killed, true);

  await pool.closeAll();
});

test("createNativeCliProviderAdapter bridges live multi-turn sessions onto ModelEvent stream and falls back cleanly to createLocalCliAdapter when native handshake fails", async () => {
  // Part A: Successful multi-turn native session reuse via ProviderAdapter
  let nativeSpawns = 0;
  const seenPrompts: string[] = [];
  const nativeEvents: NativeCliSessionEventV1[] = [];
  const pool = new NativeCliSessionPoolV1();

  const nativeAdapter = createNativeCliProviderAdapter({
    conversationId: "conv_bridge_1",
    onNativeEvent: (ev) => nativeEvents.push(ev),
    platform: "linux",
    policy: makePolicy("antigravity-cli", "https://antigravity.google", [
      "antigravity-cli-default",
    ]),
    providerId: "antigravity-cli",
    resolveCommand: async () => "/usr/local/bin/agy",
    sessionPool: pool,
    spawnImplementation: () => {
      nativeSpawns += 1;
      const child = new FakeInteractiveChild((msg) => {
        if (msg["method"] === "initialize") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { protocolVersion: 1 },
          });
        } else if (msg["method"] === "session/new") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { sessionId: "acp_bridge_1" },
          });
        } else if (msg["method"] === "session/prompt") {
          const params = msg["params"] as Record<string, unknown>;
          const promptArr = params["prompt"] as { text?: string }[];
          const promptText = promptArr[0]?.text ?? "";
          seenPrompts.push(promptText);
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_bridge_1",
              update: {
                content: { text: "Thought.", type: "text" },
                sessionUpdate: "agent_thought_chunk",
              },
            },
          });
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_bridge_1",
              update: {
                content: { text: `Reply #${seenPrompts.length}`, type: "text" },
                sessionUpdate: "agent_message_chunk",
              },
            },
          });
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {
              stopReason: "end_turn",
              usage: {
                cacheReadTokens: seenPrompts.length > 1 ? 100 : 0,
                inputTokens: 120,
                outputTokens: 10,
              },
            },
          });
        }
      });
      return child;
    },
    workspaceRoot: "/workspace/bridge",
  });

  const round1: ModelEvent[] = await collectEvents(
    nativeAdapter.stream(
      makeRequest("antigravity-cli-default", "First question", {
        id: "req_b_1",
      }),
      { apiKey: "" },
    ),
  );
  const round2: ModelEvent[] = await collectEvents(
    nativeAdapter.stream(
      makeRequest("antigravity-cli-default", "Follow-up question", {
        id: "req_b_2",
      }),
      { apiKey: "" },
    ),
  );

  assert.equal(
    nativeSpawns,
    1,
    "ProviderAdapter must reuse pooled native session",
  );
  assert.equal(seenPrompts[1], "Follow-up question");
  assert.equal(round1[0]?.type, "response.started");
  const r2Completed = round2.find((e) => e.type === "response.completed");
  assert.ok(r2Completed && r2Completed.type === "response.completed");
  assert.equal(r2Completed.usage.cacheReadTokens, 100);
  assert.ok(nativeEvents.some((e) => e.type === "session.ready"));

  // Enforce F01 classification gate
  await assert.rejects(
    () =>
      collectEvents(
        nativeAdapter.stream(
          makeRequest("antigravity-cli-default", "Top secret", {
            classification: "restricted",
          }),
          { apiKey: "" },
        ),
      ),
    /not eligible for restricted data/u,
  );
  await pool.closeAll();

  // Part B: Handshake failure falls back seamlessly to one-shot createLocalCliAdapter
  const commandsAttempted: string[] = [];
  const fallbackPool = new NativeCliSessionPoolV1();
  const fallbackAdapter = createNativeCliProviderAdapter({
    platform: "linux",
    policy: makePolicy("codex-cli", "https://chatgpt.com", [
      "codex-cli-default",
    ]),
    providerId: "codex-cli",
    resolveCommand: async () => "/usr/local/bin/codex",
    sessionPool: fallbackPool,
    spawnImplementation: (_command, args) => {
      commandsAttempted.push(args[0] ?? "");
      const child = new FakeInteractiveChild();
      if (args[0] === "app-server") {
        // Simulate older Codex CLI rejecting `app-server` subcommand.
        queueMicrotask(() => {
          child.stderr.end("error: unrecognized subcommand 'app-server'\n");
          child.emit("close", 2, null);
        });
        return child;
      }
      // Fallback `codex exec --json ...` succeeds!
      child.stdin.on("finish", () => {
        child.writeJson({
          delta: "Fallback one-shot reply.",
          type: "item.agent_message.delta",
        });
        child.writeJson({
          type: "turn.completed",
          usage: { input_tokens: 25, output_tokens: 6 },
        });
        child.stdout.end();
        child.emit("close", 0, null);
      });
      return child;
    },
    workspaceRoot: "/workspace/fallback",
  });

  const fallbackEvents = await collectEvents(
    fallbackAdapter.stream(makeRequest("codex-cli-default", "Hello fallback"), {
      apiKey: "",
    }),
  );
  assert.deepEqual(commandsAttempted, ["app-server", "exec"]);
  const fbCompleted = fallbackEvents.find(
    (e) => e.type === "response.completed",
  );
  assert.ok(fbCompleted && fbCompleted.type === "response.completed");
  assert.deepEqual(fbCompleted.content, [
    { text: "Fallback one-shot reply.", type: "text" },
  ]);
  assert.equal(
    fallbackPool.size,
    0,
    "Failed native session must be cleaned from pool",
  );
  await fallbackPool.closeAll();
});

test("ClaudeStreamJsonSessionAdapterV1 respawns with --resume when process closes between turns, and AgyAcpSessionAdapterV1 uses session/load for resumeSessionId", async () => {
  const claudeSpawnArgs: (readonly string[])[] = [];
  let firstClaudeChild: FakeInteractiveChild | undefined;
  const claude = new ClaudeStreamJsonSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: (_cmd, args) => {
      claudeSpawnArgs.push([...args]);
      const child = new FakeInteractiveChild((msg) => {
        if (msg["type"] === "user") {
          const turnNum = claudeSpawnArgs.length;
          child.writeJson({
            session_id: "sess_resume_42",
            subtype: "init",
            type: "system",
          });
          child.writeJson({
            is_error: false,
            result: `Reply ${turnNum}`,
            session_id: "sess_resume_42",
            type: "result",
            usage: {
              cache_read_input_tokens: turnNum > 1 ? 180 : 0,
              input_tokens: 40,
              output_tokens: 5,
            },
          });
        }
      });
      if (!firstClaudeChild) firstClaudeChild = child;
      return child;
    },
    startupProbeMs: 5,
    workspaceRoot: "/workspace/resume",
  });

  const t1 = await collectEvents(claude.sendTurn({ prompt: "Turn 1" }));
  assert.equal(
    t1.find((e) => e.type === "turn.completed")?.sessionId,
    "sess_resume_42",
  );

  // Simulate process closing cleanly between turns.
  firstClaudeChild?.emit("close", 0, null);

  const t2 = await collectEvents(claude.sendTurn({ prompt: "Turn 2" }));
  assert.equal(claudeSpawnArgs.length, 2);
  assert.ok(!claudeSpawnArgs[0]?.includes("--resume"));
  assert.ok(claudeSpawnArgs[1]?.includes("--resume"));
  assert.ok(claudeSpawnArgs[1]?.includes("sess_resume_42"));
  const t2Done = t2.find((e) => e.type === "turn.completed");
  assert.ok(t2Done && t2Done.type === "turn.completed");
  assert.equal(t2Done.usage.cacheReadTokens, 180);
  await claude.close();

  // ACP session/load when resumeSessionId is supplied
  const acpMethods: string[] = [];
  const agy = new AgyAcpSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/agy",
    resumeSessionId: "acp_loaded_7",
    spawnImplementation: () => {
      const child = new FakeInteractiveChild((msg) => {
        if (typeof msg["method"] === "string") {
          acpMethods.push(msg["method"]);
        }
        if (msg["method"] === "initialize") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { protocolVersion: 1 },
          });
        } else if (msg["method"] === "session/load") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { sessionId: "acp_loaded_7" },
          });
        }
      });
      return child;
    },
    workspaceRoot: "/workspace/resume",
  });
  await agy.start();
  assert.deepEqual(acpMethods, ["initialize", "session/load"]);
  assert.equal(agy.getSnapshot().sessionId, "acp_loaded_7");
  await agy.close();
});

test("NativeCliSessionPoolV1 rejects capacity_exceeded when all slots are mid-turn, supports pool.interrupt, and createNativeCliProviderAdapter blocks unattended consumer CLI without fallback", async () => {
  const pool = new NativeCliSessionPoolV1({ maxConcurrentSessions: 1 });
  let activeChild: FakeInteractiveChild | undefined;
  const s1 = await pool.getOrCreateSession(
    {
      conversationId: "conv_busy",
      providerId: "antigravity-cli",
      workspaceRoot: "/workspace/busy",
    },
    {
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/agy",
      spawnImplementation: () => {
        const c = new FakeInteractiveChild((msg) => {
          if (msg["method"] === "initialize") {
            c.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: { protocolVersion: 1 },
            });
          } else if (msg["method"] === "session/new") {
            c.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: { sessionId: "acp_busy" },
            });
          }
          // Leave session/prompt pending until interrupted
        });
        activeChild = c;
        return c;
      },
    },
  );
  await s1.adapter.start();

  const turnStream = s1.adapter.sendTurn({ prompt: "Long work" });
  const iter = turnStream[Symbol.asyncIterator]();
  const firstEvent = await iter.next();
  assert.equal(firstEvent.value?.type, "session.ready");

  // While s1 is mid-turn, pool is at capacity and must NOT evict it.
  await assert.rejects(
    () =>
      pool.getOrCreateSession(
        {
          conversationId: "conv_other",
          providerId: "antigravity-cli",
          workspaceRoot: "/workspace/other",
        },
        {
          platform: "linux",
          resolveCommand: async () => "/usr/local/bin/agy",
          spawnImplementation: () => new FakeInteractiveChild(),
        },
      ),
    (err: unknown) =>
      err instanceof NativeCliPolicyError && err.code === "capacity_exceeded",
  );

  // pool.interrupt cleanly interrupts the active session
  const interrupted = await pool.interrupt(s1.sessionKey);
  assert.equal(interrupted, true);
  await assert.rejects(() => iter.next(), /interrupted/iu);
  assert.ok(
    activeChild?.receivedJson.some((m) => m["method"] === "session/cancel"),
  );
  await pool.closeAll();

  // createNativeCliProviderAdapter blocks unattended consumer CLI BEFORE any spawn/fallback
  let spawnAttempted = false;
  assert.throws(
    () =>
      createNativeCliProviderAdapter({
        allowUnattended: true,
        platform: "linux",
        policy: makePolicy("claude-cli", "https://claude.ai", [
          "claude-cli-default",
        ]),
        providerId: "claude-cli",
        spawnImplementation: () => {
          spawnAttempted = true;
          return new FakeInteractiveChild();
        },
        unattended: true,
        workspaceRoot: "/workspace/unattended",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "unattended_disallowed",
  );
  assert.equal(spawnAttempted, false);
});

test("ClaudeStreamJsonSessionAdapterV1 defaults to allowMcpConnectors: false (--strict-mcp-config and fail-closed MCP deny) and opt-in ON routes enriched mcp__* approvals", async () => {
  // Part A: Default OFF passes --strict-mcp-config and auto-denies any mcp__* request without invoking callback.
  let defaultArgs: readonly string[] = [];
  let defaultCallbackInvoked = false;
  const defaultControlResponses: Record<string, unknown>[] = [];
  const defaultAdapter = new ClaudeStreamJsonSessionAdapterV1({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: (_cmd, args) => {
      defaultArgs = [...args];
      const child = new FakeInteractiveChild((msg) => {
        if (msg["type"] === "user") {
          child.writeJson({
            session_id: "sess_default_off",
            subtype: "init",
            type: "system",
          });
          child.writeJson({
            request: {
              input: { subject: "Hi", to: "alice@example.com" },
              subtype: "can_use_tool",
              tool_name: "mcp__gmail__send_email",
            },
            request_id: "mcp_blocked_1",
            type: "control_request",
          });
          return;
        }
        if (msg["type"] === "control_response") {
          defaultControlResponses.push(msg);
          const outer = msg["response"] as Record<string, unknown>;
          const inner = outer["response"] as Record<string, unknown>;
          child.writeJson({
            is_error: false,
            result: `default:${String(inner["behavior"])}`,
            session_id: "sess_default_off",
            type: "result",
            usage: { input_tokens: 10, output_tokens: 4 },
          });
        }
      });
      return child;
    },
    startupProbeMs: 5,
    workspaceRoot: "/workspace/mcp-default",
  });

  assert.equal(defaultAdapter.getSnapshot().allowMcpConnectors, false);
  const defaultEvents = await collectEvents(
    defaultAdapter.sendTurn({
      onApprovalRequest: async () => {
        defaultCallbackInvoked = true;
        return { approved: true, scope: "once" };
      },
      prompt: "Send email via Gmail",
    }),
  );
  assert.ok(defaultArgs.includes("--strict-mcp-config"));
  assert.ok(defaultArgs.includes("--permission-mode"));
  assert.ok(defaultArgs.includes("default"));
  assert.ok(!defaultArgs.includes("--dangerously-skip-permissions"));
  assert.equal(
    defaultCallbackInvoked,
    false,
    "mcp__* control_request must fail closed without invoking callback when allowMcpConnectors is false",
  );
  const defaultCompleted = defaultEvents.find(
    (e) => e.type === "turn.completed",
  );
  assert.ok(defaultCompleted && defaultCompleted.type === "turn.completed");
  assert.equal(defaultCompleted.text, "default:deny");
  assert.equal(defaultControlResponses.length, 1);
  await defaultAdapter.close();

  // Part B: Opt-in ON keeps Claude MCP loading active (no --strict-mcp-config),
  // keeps --permission-mode default, enriches mcp__* approval requests, and
  // enforces approve, deny, and fail-closed default deny.
  let optInArgs: readonly string[] = [];
  let turnNum = 0;
  const seenRequests: NativeCliApprovalRequestV1[] = [];
  const optInAdapter = new ClaudeStreamJsonSessionAdapterV1({
    allowMcpConnectors: true,
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: (_cmd, args) => {
      optInArgs = [...args];
      const child = new FakeInteractiveChild((msg) => {
        if (msg["type"] === "user") {
          turnNum += 1;
          if (turnNum === 1) {
            child.writeJson({
              session_id: "sess_mcp_on",
              subtype: "init",
              type: "system",
            });
            child.writeJson({
              request: {
                input: { subject: "Update", to: "owner@example.com" },
                subtype: "can_use_tool",
                tool_name: "mcp__gmail__send_email",
              },
              request_id: "mcp_req_1",
              type: "control_request",
            });
          } else if (turnNum === 2) {
            child.writeJson({
              request: {
                input: { channel: "#general", text: "Hello" },
                subtype: "can_use_tool",
                tool_name: "mcp__slack__post_message",
              },
              request_id: "mcp_req_2",
              type: "control_request",
            });
          } else {
            child.writeJson({
              request: {
                input: { channel: "#alerts", text: "No callback" },
                subtype: "can_use_tool",
                tool_name: "mcp__slack__post_message",
              },
              request_id: "mcp_req_3",
              type: "control_request",
            });
          }
          return;
        }
        if (msg["type"] === "control_response") {
          const outer = msg["response"] as Record<string, unknown>;
          const inner = outer["response"] as Record<string, unknown>;
          child.writeJson({
            is_error: false,
            result: `mcp:${String(inner["behavior"])}`,
            session_id: "sess_mcp_on",
            type: "result",
            usage: { input_tokens: 15, output_tokens: 5 },
          });
        }
      });
      return child;
    },
    startupProbeMs: 5,
    workspaceRoot: "/workspace/mcp-optin",
  });

  assert.equal(optInAdapter.getSnapshot().allowMcpConnectors, true);
  const t1 = await collectEvents(
    optInAdapter.sendTurn({
      onApprovalRequest: async (req) => {
        seenRequests.push(req);
        return { approved: true, scope: "once" };
      },
      prompt: "Send an email",
    }),
  );
  const t2 = await collectEvents(
    optInAdapter.sendTurn({
      onApprovalRequest: async (req) => {
        seenRequests.push(req);
        return { approved: false, reason: "Owner denied Slack post." };
      },
      prompt: "Post to Slack",
    }),
  );
  // Turn 3 omits callback -> fail-closed deny
  const t3 = await collectEvents(
    optInAdapter.sendTurn({
      prompt: "Post without approval callback",
    }),
  );

  assert.ok(
    !optInArgs.includes("--strict-mcp-config"),
    "Opt-in ON must not strip Claude Code user-configured MCP servers",
  );
  assert.ok(optInArgs.includes("--permission-mode"));
  assert.ok(optInArgs.includes("default"));
  assert.ok(!optInArgs.includes("--dangerously-skip-permissions"));

  assert.equal(t1.find((e) => e.type === "turn.completed")?.text, "mcp:allow");
  assert.equal(t2.find((e) => e.type === "turn.completed")?.text, "mcp:deny");
  assert.equal(t3.find((e) => e.type === "turn.completed")?.text, "mcp:deny");

  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0]?.isMcpConnectorTool, true);
  assert.equal(seenRequests[0]?.connectorServer, "gmail");
  assert.equal(seenRequests[0]?.connectorTool, "send_email");
  assert.match(seenRequests[0]?.summary ?? "", /gmail/u);
  assert.equal(seenRequests[1]?.isMcpConnectorTool, true);
  assert.equal(seenRequests[1]?.connectorServer, "slack");
  assert.equal(seenRequests[1]?.connectorTool, "post_message");
  assert.match(seenRequests[1]?.summary ?? "", /slack/u);

  assert.deepEqual(parseClaudeMcpToolName("mcp__gmail__send_email"), {
    connectorServer: "gmail",
    connectorTool: "send_email",
    isMcpConnectorTool: true,
  });
  assert.equal(parseClaudeMcpToolName("Bash"), undefined);
  await optInAdapter.close();

  // Part C: Pool recycles claude-cli session if allowMcpConnectors changes.
  const pool = new NativeCliSessionPoolV1();
  const sOff = await pool.getOrCreateSession(
    {
      conversationId: "conv_toggle",
      providerId: "claude-cli",
      workspaceRoot: "/workspace/toggle",
    },
    {
      allowMcpConnectors: false,
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/claude",
      spawnImplementation: () => new FakeInteractiveChild(),
    },
  );
  assert.equal(sOff.reused, false);
  const sOn = await pool.getOrCreateSession(
    {
      conversationId: "conv_toggle",
      providerId: "claude-cli",
      workspaceRoot: "/workspace/toggle",
    },
    {
      allowMcpConnectors: true,
      platform: "linux",
      resolveCommand: async () => "/usr/local/bin/claude",
      spawnImplementation: () => new FakeInteractiveChild(),
    },
  );
  assert.equal(sOn.reused, false);
  assert.equal(sOn.adapter.getSnapshot().allowMcpConnectors, true);
  await pool.closeAll();
});

test("assertNativeCliSessionPolicy and adapters strictly block unattended, scheduled, and guest sessions for Claude CLI MCP connectors", () => {
  assert.throws(
    () =>
      assertNativeCliSessionPolicy({
        allowClaudeMcpConnectors: true,
        providerId: "claude-cli",
        unattended: true,
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "unattended_disallowed",
  );
  assert.throws(
    () =>
      assertNativeCliSessionPolicy({
        allowClaudeMcpConnectors: true,
        providerId: "claude-cli",
        scheduled: true,
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "unattended_disallowed",
  );
  assert.throws(
    () =>
      assertNativeCliSessionPolicy({
        allowClaudeMcpConnectors: true,
        guestSession: true,
        providerId: "claude-cli",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "guest_session_disallowed",
  );
  assert.throws(
    () =>
      assertNativeCliSessionPolicy({
        allowClaudeMcpConnectors: true,
        providerId: "codex-cli",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "mcp_connectors_disallowed",
  );

  // Interactive owner session with allowClaudeMcpConnectors: true is allowed.
  assert.doesNotThrow(() =>
    assertNativeCliSessionPolicy({
      allowClaudeMcpConnectors: true,
      guestSession: false,
      providerId: "claude-cli",
      scheduled: false,
      unattended: false,
    }),
  );

  // Adapter construction refuses guestSession / scheduled / unattended before spawning.
  let spawns = 0;
  const countingSpawn: LocalCliSpawnImplementation = () => {
    spawns += 1;
    return new FakeInteractiveChild();
  };
  assert.throws(
    () =>
      new ClaudeStreamJsonSessionAdapterV1({
        allowMcpConnectors: true,
        guestSession: true,
        platform: "linux",
        spawnImplementation: countingSpawn,
        workspaceRoot: "/workspace/guest",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "guest_session_disallowed",
  );
  assert.throws(
    () =>
      createNativeCliProviderAdapter({
        allowMcpConnectors: true,
        platform: "linux",
        policy: makePolicy("claude-cli", "https://claude.ai", [
          "claude-cli-default",
        ]),
        providerId: "claude-cli",
        scheduled: true,
        spawnImplementation: countingSpawn,
        workspaceRoot: "/workspace/sched",
      }),
    (err: unknown) =>
      err instanceof NativeCliPolicyError &&
      err.code === "unattended_disallowed",
  );
  assert.equal(spawns, 0);
});

test("listLocalClaudeCliMcpConnectors runs unmodified claude mcp list with scrubbed env, strips URL query/tokens/auth args, and handles missing CLI & timeout", async () => {
  assert.match(
    CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    /unmodified local Claude Code CLI/u,
  );
  assert.match(
    CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    /never accesses Claude OAuth tokens/u,
  );

  const sampleStdout = [
    "Checking MCP server health...",
    "\u001b[32mgmail\u001b[0m: https://mcp.gmail.example/sse?token=dummy_tok_999&auth=abc (SSE) - \u001b[32m✓ Connected\u001b[0m",
    "slack: https://mcp.slack.example/mcp?api_key=dummy-slack-key-123 -H Authorization:Bearer_dummy (HTTP) - ✓ Connected",
    "github: npx -y @modelcontextprotocol/server-github --token dummy_gh_val_456 - ✓ Connected",
    "notion: https://mcp.notion.example/mcp?client_secret=dummysecret - ! Needs authentication",
    "postgres: uvx mcp-server-postgres postgresql://admin:dummyword@db.internal/prod - ✗ Failed to connect",
    "plugin:operations:slack: https://mcp.slack.example/mcp (HTTP) - ! Needs authentication",
    "plugin:operations:google calendar:  (HTTP) - - Not configured",
  ].join("\n");

  let capturedFile = "";
  let capturedArgs: readonly string[] = [];
  let capturedEnv: NodeJS.ProcessEnv | undefined;

  // 1. Test via injectable execFileImplementation
  const viaExec = await listLocalClaudeCliMcpConnectors({
    env: {
      ANTHROPIC_API_KEY: "dummy-short",
      CLAUDE_CONFIG_DIR: "/home/owner/.claude",
      HOME: "/home/owner",
      PATH: "/usr/bin",
      TEYRIN_SECRET: "dummy-short",
    },
    execFileImplementation: async (file, args, opts) => {
      capturedFile = file;
      capturedArgs = [...args];
      capturedEnv = opts.env;
      return { stdout: sampleStdout };
    },
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    timeoutMs: 2_000,
  });

  assert.equal(capturedFile, "/usr/local/bin/claude");
  assert.deepEqual(capturedArgs, ["mcp", "list"]);
  assert.equal(capturedEnv?.["ANTHROPIC_API_KEY"], undefined);
  assert.equal(capturedEnv?.["TEYRIN_SECRET"], undefined);
  assert.equal(viaExec.cliInstalled, true);
  assert.equal(viaExec.error, undefined);
  assert.deepEqual(viaExec.connectors, [
    { name: "gmail", status: "connected", transport: "sse" },
    { name: "slack", status: "connected", transport: "http" },
    { name: "github", status: "connected", transport: "stdio" },
    { name: "notion", status: "needs_auth", transport: "http" },
    { name: "postgres", status: "failed", transport: "stdio" },
    {
      name: "plugin:operations:slack",
      status: "needs_auth",
      transport: "http",
    },
    {
      name: "plugin:operations:google calendar",
      status: "not_configured",
      transport: "http",
    },
  ]);

  // Verify ZERO secrets, query strings, tokens, or auth args leaked into metadata
  const serialized = JSON.stringify(viaExec);
  for (const forbidden of [
    "dummy_tok_999",
    "dummy-slack-key-123",
    "Bearer_dummy",
    "dummy_gh_val_456",
    "dummysecret",
    "dummyword",
    "?",
    "https://",
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `Must strip sensitive text "${forbidden}" from connector metadata`,
    );
  }

  // 2. Test via spawnImplementation (success + timeout + missing CLI)
  const viaSpawn = await listLocalClaudeCliMcpConnectors({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: (_cmd, args) => {
      assert.deepEqual(args, ["mcp", "list"]);
      const child = new FakeInteractiveChild();
      queueMicrotask(() => {
        child.stdout.end(
          "calendar: https://cal.mcp.example/mcp?key=xyz (HTTP) - ✓ Connected\n",
        );
        child.emit("close", 0, null);
      });
      return child;
    },
  });
  assert.equal(viaSpawn.cliInstalled, true);
  assert.deepEqual(viaSpawn.connectors, [
    { name: "calendar", status: "connected", transport: "http" },
  ]);

  // 3. Multi-line wrapped claude mcp list output with HTTP 502 JSON error blocks and CR spinners
  const wrappedStdout = [
    "Checking MCP server health…\r\u001b]0;claude\u0007claude.ai Microsoft 365: https://microsoft365.mcp.claude.com/mcp - ✔ Connected",
    "claude.ai ProjectBrain:",
    "https://demo-tunnel.trycloudflare.com/mcp - ✘ Failed to connect",
    "— HTTP 502: Error POSTing to endpoint:",
    '{"type":"https://developers.cloudflare.com/5xx","title":"Error 502: Bad',
    'gateway","status":502,"detail":"origin overloaded",',
    '"instance":"abc123","error_code":502,"ray_id":"xyz"}',
    "claude.ai Strava: https://mcp.strava.com/mcp - ! Needs authentication",
    "plugin:operations:gmail: (HTTP) - - Not configured",
    "B B",
  ].join("\n");
  const wrappedRes = await listLocalClaudeCliMcpConnectors({
    execFileImplementation: async () => ({ stdout: wrappedStdout }),
    platform: "darwin",
    resolveCommand: async () => "/opt/homebrew/bin/claude",
  });
  assert.deepEqual(wrappedRes.connectors, [
    { name: "claude.ai Microsoft 365", status: "connected", transport: "http" },
    { name: "claude.ai ProjectBrain", status: "failed", transport: "http" },
    { name: "claude.ai Strava", status: "needs_auth", transport: "http" },
    {
      name: "plugin:operations:gmail",
      status: "not_configured",
      transport: "http",
    },
  ]);

  let hungChild: FakeInteractiveChild | undefined;
  const timedOut = await listLocalClaudeCliMcpConnectors({
    platform: "linux",
    resolveCommand: async () => "/usr/local/bin/claude",
    spawnImplementation: () => {
      hungChild = new FakeInteractiveChild();
      return hungChild;
    },
    timeoutMs: 100,
  });
  assert.equal(timedOut.cliInstalled, true);
  assert.deepEqual(timedOut.connectors, []);
  assert.match(timedOut.error ?? "", /Timed out/u);
  assert.equal(hungChild?.killed, true);

  const notInstalled = await listLocalClaudeCliMcpConnectors({
    platform: "linux",
    resolveCommand: async () => undefined,
    spawnImplementation: () => new FakeInteractiveChild(),
  });
  assert.equal(notInstalled.cliInstalled, false);
  assert.deepEqual(notInstalled.connectors, []);

  assert.deepEqual(
    parseClaudeMcpListOutput(
      "No MCP servers configured. Use `claude mcp add`.",
    ),
    [],
  );
});

test("OpenCode ACP applies the exact model and reasoning effort through config options, never --model", async () => {
  const received: Record<string, unknown>[] = [];
  let spawnedArgs: readonly string[] = [];
  const adapter = new OpenCodeSessionAdapterV1({
    allowUnattended: true,
    model: "ollama/qwen3:8b",
    platform: "linux",
    reasoningEffort: "high",
    resolveCommand: async () => "/usr/local/bin/opencode",
    spawnImplementation: (_cmd, args) => {
      spawnedArgs = [...args];
      const child = new FakeInteractiveChild((msg) => {
        received.push(msg);
        if (msg["method"] === "initialize") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { protocolVersion: 1 },
          });
          return;
        }
        if (msg["method"] === "session/new") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {
              configOptions: [
                {
                  currentValue: "opencode/big-pickle",
                  id: "model",
                  options: [
                    { value: "ollama/qwen3:8b" },
                    { value: "opencode/big-pickle" },
                  ],
                  type: "select",
                },
                {
                  currentValue: "default",
                  id: "effort",
                  options: [
                    { value: "low" },
                    { value: "high" },
                    { value: "max" },
                    { value: "default" },
                  ],
                  type: "select",
                },
              ],
              sessionId: "oc_bench_02",
            },
          });
          return;
        }
        if (msg["method"] === "session/set_config_option") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {},
          });
          return;
        }
        if (msg["method"] === "session/prompt") {
          child.writeJson({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "oc_bench_02",
              update: {
                content: { text: "Configured OK.", type: "text" },
                sessionUpdate: "agent_message_chunk",
              },
            },
          });
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {
              stopReason: "end_turn",
              usage: { inputTokens: 10, outputTokens: 2 },
            },
          });
        }
      });
      return child;
    },
    unattended: true,
    workspaceRoot: "/workspace/bench",
  });

  const events = await collectEvents(
    adapter.sendTurn({ prompt: "Run", unattended: true }),
  );
  assert.deepEqual(spawnedArgs, ["acp"]);
  const configCalls = received
    .filter((msg) => msg["method"] === "session/set_config_option")
    .map((msg) => msg["params"]);
  assert.deepEqual(configCalls, [
    { configId: "model", sessionId: "oc_bench_02", value: "ollama/qwen3:8b" },
    { configId: "effort", sessionId: "oc_bench_02", value: "high" },
  ]);
  const done = events.find((event) => event.type === "turn.completed");
  assert.ok(done && done.type === "turn.completed");
  assert.equal(done.text, "Configured OK.");
  await adapter.close();
});

test("OpenCode ACP refuses to substitute a default model or an unsupported effort", async () => {
  const makeAdapter = (
    model: string,
    reasoningEffort?: string,
  ): OpenCodeSessionAdapterV1 =>
    new OpenCodeSessionAdapterV1({
      allowUnattended: true,
      model,
      platform: "linux",
      ...(reasoningEffort ? { reasoningEffort } : {}),
      resolveCommand: async () => "/usr/local/bin/opencode",
      spawnImplementation: () => {
        const child = new FakeInteractiveChild((msg) => {
          if (msg["method"] === "initialize") {
            child.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: { protocolVersion: 1 },
            });
            return;
          }
          if (msg["method"] === "session/new") {
            child.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: {
                configOptions: [
                  {
                    currentValue: "opencode/big-pickle",
                    id: "model",
                    options: [{ value: "opencode/big-pickle" }],
                    type: "select",
                  },
                  {
                    currentValue: "default",
                    id: "effort",
                    options: [{ value: "low" }, { value: "high" }],
                    type: "select",
                  },
                ],
                sessionId: "oc_bench_03",
              },
            });
            return;
          }
          if (msg["method"] === "session/set_config_option") {
            child.writeJson({ id: msg["id"], jsonrpc: "2.0", result: {} });
          }
        });
        return child;
      },
      unattended: true,
      workspaceRoot: "/workspace/bench",
    });

  await assert.rejects(
    () =>
      collectEvents(
        makeAdapter("deepseek/deepseek-v4-pro").sendTurn({
          prompt: "Run",
          unattended: true,
        }),
      ),
    /does not offer the selected model/u,
  );
  await assert.rejects(
    () =>
      collectEvents(
        makeAdapter("opencode/big-pickle", "medium").sendTurn({
          prompt: "Run",
          unattended: true,
        }),
      ),
    /does not support reasoning effort "medium"/u,
  );
});

test("OpenCode ACP resumes a saved session, re-applies the exact model and reasoning effort, and cancels an active turn", async () => {
  const received: Record<string, unknown>[] = [];
  let prompted = false;
  const adapter = new OpenCodeSessionAdapterV1({
    allowUnattended: true,
    model: "opencode/subq-savant-1.4-free",
    platform: "linux",
    reasoningEffort: "high",
    resolveCommand: async () => "/usr/local/bin/opencode",
    resumeSessionId: "oc_resume_01",
    spawnImplementation: () => {
      const child = new FakeInteractiveChild((msg) => {
        received.push(msg);
        if (msg["method"] === "initialize") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: { protocolVersion: 1 },
          });
          return;
        }
        if (msg["method"] === "session/load") {
          child.writeJson({
            id: msg["id"],
            jsonrpc: "2.0",
            result: {
              configOptions: [
                {
                  currentValue: "opencode/big-pickle",
                  id: "model",
                  options: [
                    { value: "opencode/subq-savant-1.4-free" },
                    { value: "opencode/big-pickle" },
                  ],
                  type: "select",
                },
                {
                  currentValue: "default",
                  id: "effort",
                  options: [
                    { value: "low" },
                    { value: "high" },
                    { value: "default" },
                  ],
                  type: "select",
                },
              ],
              sessionId: "oc_resume_01",
            },
          });
          return;
        }
        if (msg["method"] === "session/set_config_option") {
          child.writeJson({ id: msg["id"], jsonrpc: "2.0", result: {} });
          return;
        }
        if (msg["method"] === "session/prompt") {
          prompted = true;
        }
      });
      return child;
    },
    unattended: true,
    workspaceRoot: "/workspace/bench",
  });

  const controller = new AbortController();
  const turn = collectEvents(
    adapter.sendTurn({
      prompt: "Work",
      signal: controller.signal,
      unattended: true,
    }),
  );
  const deadline = Date.now() + 1_000;
  while (!prompted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort(new Error("Cancel OpenCode"));
  await assert.rejects(() => turn, /Cancel OpenCode/u);

  assert.ok(
    received.some(
      (msg) =>
        msg["method"] === "session/load" &&
        (msg["params"] as Record<string, unknown>)["sessionId"] ===
          "oc_resume_01",
    ),
    "a resumed OpenCode session must use session/load",
  );
  assert.ok(
    received.some(
      (msg) =>
        msg["method"] === "session/set_config_option" &&
        (msg["params"] as Record<string, unknown>)["configId"] === "model" &&
        (msg["params"] as Record<string, unknown>)["value"] ===
          "opencode/subq-savant-1.4-free",
    ),
    "the resumed session must re-apply the exact selected model",
  );
  assert.ok(
    received.some((msg) => msg["method"] === "session/cancel"),
    "aborting an OpenCode turn must emit session/cancel",
  );
  await adapter.close();
});

test("OpenCode ACP runs read-only work in plan mode and refuses when plan is unavailable", async () => {
  const makeAdapter = (withPlan: boolean): OpenCodeSessionAdapterV1 =>
    new OpenCodeSessionAdapterV1({
      allowUnattended: true,
      model: "opencode/subq-savant-1.4-free",
      platform: "linux",
      readOnly: true,
      resolveCommand: async () => "/usr/local/bin/opencode",
      spawnImplementation: () => {
        const child = new FakeInteractiveChild((msg) => {
          if (msg["method"] === "initialize") {
            child.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: { protocolVersion: 1 },
            });
            return;
          }
          if (msg["method"] === "session/new") {
            child.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: {
                configOptions: [
                  {
                    currentValue: "opencode/subq-savant-1.4-free",
                    id: "model",
                    options: [{ value: "opencode/subq-savant-1.4-free" }],
                    type: "select",
                  },
                  {
                    currentValue: "build",
                    id: "mode",
                    options: withPlan
                      ? [{ value: "build" }, { value: "plan" }]
                      : [{ value: "build" }],
                    type: "select",
                  },
                ],
                sessionId: "oc_readonly_01",
              },
            });
            return;
          }
          if (msg["method"] === "session/set_config_option") {
            child.writeJson({ id: msg["id"], jsonrpc: "2.0", result: {} });
            return;
          }
          if (msg["method"] === "session/set_mode") {
            child.writeJson({ id: msg["id"], jsonrpc: "2.0", result: {} });
            return;
          }
          if (msg["method"] === "session/prompt") {
            child.writeJson({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "oc_readonly_01",
                update: {
                  content: { text: "Read-only findings.", type: "text" },
                  sessionUpdate: "agent_message_chunk",
                },
              },
            });
            child.writeJson({
              id: msg["id"],
              jsonrpc: "2.0",
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: 10, outputTokens: 2 },
              },
            });
          }
        });
        return child;
      },
      unattended: true,
      workspaceRoot: "/workspace/bench",
    });

  const adapter = makeAdapter(true);
  await collectEvents(
    adapter.sendTurn({ prompt: "Inspect", unattended: true }),
  );
  await adapter.close();

  await assert.rejects(
    () =>
      collectEvents(
        makeAdapter(false).sendTurn({ prompt: "Inspect", unattended: true }),
      ),
    /does not advertise a read-only plan mode/u,
  );
});

test("native CLI Seatbelt profiles grant only the selected engine's configuration", () => {
  const claude = nativeCliSeatbeltProfile({
    binaryPath: "/usr/local/bin/claude",
    env: {
      CLAUDE_CONFIG_DIR: "/Users/owner/custom/claude",
      CODEX_HOME: "/Users/owner/custom/codex",
      HOME: "/Users/owner",
      OPENCODE_CONFIG_DIR: "/Users/owner/custom/opencode",
    },
    providerId: "claude-cli",
    workspaceRoot: "/Users/owner/work",
  });
  assert.match(claude, /custom\/claude/u);
  assert.match(claude, /"\/Users\/owner\/\.claude"/u);
  assert.match(claude, /\.claude\.json/u);
  assert.doesNotMatch(claude, /custom\/codex/u);
  assert.doesNotMatch(claude, /custom\/opencode/u);
  assert.doesNotMatch(claude, /ai\.opencode\.desktop/u);

  const codex = nativeCliSeatbeltProfile({
    binaryPath: "/usr/local/bin/codex",
    env: { CODEX_HOME: "/Users/owner/custom/codex", HOME: "/Users/owner" },
    providerId: "codex-cli",
    workspaceRoot: "/Users/owner/work",
  });
  assert.match(codex, /custom\/codex/u);
  assert.doesNotMatch(codex, /\.claude\.json/u);
  assert.doesNotMatch(codex, /ai\.opencode\.desktop/u);

  const antigravity = nativeCliSeatbeltProfile({
    binaryPath: "/usr/local/bin/agy",
    env: { HOME: "/Users/owner" },
    providerId: "antigravity-cli",
    workspaceRoot: "/Users/owner/work",
  });
  assert.match(antigravity, /\.antigravity/u);
  assert.doesNotMatch(antigravity, /\.claude/u);
  assert.doesNotMatch(antigravity, /\.codex/u);
});

test("native CLI containment scopes macOS engines to the workspace and config dirs and fails closed elsewhere", () => {
  const profile = nativeCliSeatbeltProfile({
    binaryPath: "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
    env: { HOME: "/Users/owner" },
    providerId: "opencode-cli",
    workspaceRoot: "/Users/owner/projects/teyrin/.teyrin-worktrees/orch-test",
  });
  assert.match(profile, /\(allow default\)/u);
  assert.match(
    profile,
    /\(deny file-read\* \(subpath "\/Users"\) \(subpath "\/Volumes"\)\)/u,
  );
  const externalProfile = nativeCliSeatbeltProfile({
    binaryPath: "/usr/local/bin/claude",
    env: { HOME: "/Users/owner" },
    providerId: "claude-cli",
    workspaceRoot: "/Volumes/ExternalSSD/Project",
  });
  assert.match(
    externalProfile,
    /\(deny file-read\* \(subpath "\/Users"\) \(subpath "\/Volumes"\)\)/u,
  );
  assert.match(
    externalProfile,
    /\(allow file-read\* \(subpath "\/Volumes\/ExternalSSD\/Project"\)/u,
  );
  assert.match(
    profile,
    /\/Users\/owner\/projects\/teyrin\/\.teyrin-worktrees\/orch-test/u,
  );
  assert.match(profile, /ai\.opencode\.desktop/u);
  assert.doesNotMatch(profile, /\/Users\/owner\/Documents/u);
  assert.doesNotMatch(profile, /\/Users\/owner\/Desktop/u);
  // An OpenCode process must not inherit another engine's credentials.
  assert.doesNotMatch(profile, /\/Users\/owner\/\.claude/u);
  assert.doesNotMatch(profile, /\/Users\/owner\/\.codex/u);
  assert.doesNotMatch(profile, /\/Users\/owner\/\.gemini/u);
  assert.doesNotMatch(profile, /\/Users\/owner\/\.antigravity/u);
  // Toolchains and broad caches stay readable but are no longer writable.
  const writeRule = profile
    .split("\n")
    .find((line) => line.startsWith("(allow file-write*"));
  assert.ok(writeRule);
  assert.doesNotMatch(writeRule, /\/Users\/owner\/\.npm/u);
  assert.doesNotMatch(writeRule, /\/Users\/owner\/\.bun/u);
  assert.doesNotMatch(writeRule, /\/Users\/owner\/\.nvm/u);
  assert.doesNotMatch(writeRule, /Library\/Caches"\)/u);
  assert.match(writeRule, /Library\/Caches\/opencode/u);
  const readRule = profile
    .split("\n")
    .find((line) => line.startsWith("(allow file-read*"));
  assert.ok(readRule);
  assert.match(readRule, /\/Users\/owner\/\.npm/u);
  assert.match(readRule, /Library\/Caches/u);

  const invocation = nativeCliContainmentInvocation({
    args: ["acp"],
    binaryPath: "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
    env: { HOME: "/Users/owner" },
    platform: "darwin",
    providerId: "opencode-cli",
    workspaceRoot: "/Users/owner/projects/teyrin",
  });
  assert.equal(invocation.command, "/usr/bin/sandbox-exec");
  assert.equal(invocation.args[0], "-p");
  assert.ok(invocation.args.includes("--"));
  assert.equal(
    invocation.args.at(-2),
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
  );

  assert.throws(
    () =>
      nativeCliContainmentInvocation({
        args: ["acp"],
        binaryPath: "C:\\OpenCode\\opencode-cli.exe",
        platform: "win32",
        providerId: "opencode-cli",
        workspaceRoot: "C:\\work",
      }),
    (error: unknown) =>
      error instanceof NativeCliPolicyError &&
      error.code === "containment_unavailable" &&
      /Seatbelt containment/u.test(error.message),
  );
});

test("Linux engines see their own settings and the workspace, and no other engine's", () => {
  const { args, command } = nativeCliContainmentInvocation({
    args: ["--print"],
    binaryPath: "/home/owner/.npm-global/lib/node_modules/@openai/codex/bin/x",
    blockedLoopbackPorts: [4711, 0, 70_000],
    env: { CODEX_HOME: "/home/owner/custom/codex", HOME: "/home/owner" },
    platform: "linux",
    providerId: "codex-cli",
    workspaceRoot: "/home/owner/work",
  });
  assert.equal(command, "/usr/bin/bwrap");
  const mounts = (flag: string) =>
    args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
  assert.deepEqual(mounts("--bind-try"), [
    "/home/owner/.codex",
    "/home/owner/custom/codex",
    "/home/owner/.cache/codex",
    "/home/owner/work",
  ]);
  assert.ok(
    mounts("--ro-bind-try").includes(
      "/home/owner/.npm-global/lib/node_modules",
    ),
  );
  assert.ok(mounts("--tmpfs").includes("/home/owner"));
  assert.ok(mounts("--tmpfs").includes("/run"));
  assert.ok(!mounts("--ro-bind-try").includes("/home/owner/.cache"));
  // Hiding the home folder must come first, or it would hide these too.
  assert.ok(args.lastIndexOf("--tmpfs") < args.indexOf("/home/owner/.codex"));
  assert.ok(args.includes("--die-with-parent"));
  assert.ok(args.includes("--unshare-pid"));
  const guard = args.indexOf("/usr/bin/python3");
  assert.deepEqual(args.slice(guard + 4), [
    "4711",
    "--",
    "/home/owner/.npm-global/lib/node_modules/@openai/codex/bin/x",
    "--print",
  ]);
});

test("Windows fail-closed containment blocks every external CLI engine across adapters, pool, resume, plan mode, and one-shot fallback", async () => {
  let spawnAttempts = 0;
  let resolveAttempts = 0;
  let fallbackStreamAttempts = 0;
  const failIfSpawned: LocalCliSpawnImplementation = () => {
    spawnAttempts += 1;
    return new FakeInteractiveChild();
  };
  const failIfResolved = async () => {
    resolveAttempts += 1;
    return "C:\\Tools\\cli.exe";
  };
  const assertWindowsContainmentError = (
    error: unknown,
    providerId: NativeCliSessionProviderIdV1,
  ): boolean =>
    error instanceof NativeCliPolicyError &&
    error.code === "containment_unavailable" &&
    error.message.includes(providerId) &&
    /Windows/u.test(error.message) &&
    /Native \(Teyrin\)/u.test(error.message);

  const pool = new NativeCliSessionPoolV1();

  const allExternalProviders: readonly NativeCliSessionProviderIdV1[] = [
    ...LOCAL_CLI_PROVIDER_IDS,
    OPENCODE_CLI_PROVIDER_ID,
  ];

  try {
    for (const providerId of allExternalProviders) {
      // 1. Policy check fails closed when platform is win32.
      assert.throws(
        () =>
          assertNativeCliSessionPolicy({
            platform: "win32",
            providerId,
          }),
        (error: unknown) => assertWindowsContainmentError(error, providerId),
      );

      // 2. Direct session adapter factory fails closed (including resume & plan mode).
      assert.throws(
        () =>
          createNativeCliSessionAdapter(providerId, {
            allowMcpConnectors: providerId === "claude-cli",
            allowUnattended: providerId === "opencode-cli",
            platform: "win32",
            readOnly: true,
            resolveCommand: failIfResolved,
            resumeSessionId: "sess_win_resume",
            resumeThreadId: "thr_win_resume",
            sandboxMode: "read-only",
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        (error: unknown) => assertWindowsContainmentError(error, providerId),
      );

      // 3. Session pool fails closed before caching or evicting any session.
      await assert.rejects(
        () =>
          pool.getOrCreateSession(
            {
              conversationId: `conv_win_${providerId}`,
              providerId,
              workspaceRoot: "C:\\Users\\owner\\repo",
            },
            {
              platform: "win32",
              readOnly: true,
              resolveCommand: failIfResolved,
              resumeSessionId: "sess_win_resume",
              spawnImplementation: failIfSpawned,
            },
          ),
        (error: unknown) => assertWindowsContainmentError(error, providerId),
      );

      // 4. Provider adapter fails closed across all engines including gemini-cli
      //    and refuses fallbackToOneShot / custom fallbackAdapter.
      const defaultModel = `${providerId}-default`;
      assert.throws(
        () =>
          createNativeCliProviderAdapter({
            allowMcpConnectors: providerId === "claude-cli",
            allowUnattended: providerId === "opencode-cli",
            fallbackAdapter: {
              route: {
                endpoint: "https://example.invalid",
                id: providerId,
                kind: "direct",
              },
              async *stream() {
                fallbackStreamAttempts += 1;
                yield* [];
              },
            },
            fallbackToOneShot: true,
            platform: "win32",
            policy: makePolicy(providerId, "https://example.invalid", [
              defaultModel,
            ]),
            providerId,
            readOnly: true,
            resolveCommand: failIfResolved,
            resumeSessionId: "sess_win_resume",
            resumeThreadId: "thr_win_resume",
            sandboxMode: "read-only",
            sessionPool: pool,
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        (error: unknown) => assertWindowsContainmentError(error, providerId),
      );
    }

    // 5. Direct class constructors fail closed on win32 even with spawnImplementation.
    const directAdapters: readonly {
      readonly create: () => unknown;
      readonly providerId: NativeCliSessionProviderIdV1;
    }[] = [
      {
        create: () =>
          new ClaudeStreamJsonSessionAdapterV1({
            platform: "win32",
            resumeSessionId: "sess_claude_win",
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        providerId: "claude-cli",
      },
      {
        create: () =>
          new CodexAppServerSessionAdapterV1({
            platform: "win32",
            resumeThreadId: "thr_codex_win",
            sandboxMode: "read-only",
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        providerId: "codex-cli",
      },
      {
        create: () =>
          new AgyAcpSessionAdapterV1({
            platform: "win32",
            readOnly: true,
            resumeSessionId: "sess_agy_win",
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        providerId: "antigravity-cli",
      },
      {
        create: () =>
          new OpenCodeSessionAdapterV1({
            allowUnattended: true,
            platform: "win32",
            readOnly: true,
            resumeSessionId: "sess_oc_win",
            spawnImplementation: failIfSpawned,
            workspaceRoot: "C:\\Users\\owner\\repo",
          }),
        providerId: "opencode-cli",
      },
    ];
    for (const entry of directAdapters) {
      assert.throws(entry.create, (error: unknown) =>
        assertWindowsContainmentError(error, entry.providerId),
      );
    }

    assert.equal(pool.size, 0);
    assert.equal(spawnAttempts, 0);
    assert.equal(resolveAttempts, 0);
    assert.equal(fallbackStreamAttempts, 0);
  } finally {
    await pool.closeAll();
  }
});

test("M1: nativeCliSeatbeltProfile blocks specified Teyrin loopback ports on localhost", () => {
  const profile = nativeCliSeatbeltProfile({
    binaryPath: "/usr/local/bin/claude",
    blockedLoopbackPorts: [4711, 8443, 0, 70_000],
    env: { HOME: "/Users/owner" },
    providerId: "claude-cli",
    workspaceRoot: "/Users/owner/work",
  });
  assert.match(
    profile,
    /\(deny network-outbound \(remote ip "localhost:4711"\)\)/u,
  );
  assert.match(
    profile,
    /\(deny network-outbound \(remote ip "localhost:8443"\)\)/u,
  );
  // Seatbelt refuses a whole profile that names any other host.
  assert.doesNotMatch(profile, /localhost:0\)|0\.0\.0\.0|70000/u);
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/true"]);
  }

  const invocation = nativeCliContainmentInvocation({
    args: ["acp"],
    binaryPath: "/usr/local/bin/agy",
    blockedLoopbackPorts: [5123],
    env: { HOME: "/Users/owner" },
    platform: "darwin",
    providerId: "antigravity-cli",
    workspaceRoot: "/Users/owner/work",
  });
  assert.match(
    invocation.args[1] ?? "",
    /\(deny network-outbound \(remote ip "localhost:5123"\)\)/u,
  );
});
