import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  DEFAULT_CHAT_LOOP_LIMITS_V1,
  DESKTOP_CHAT_V2_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type AuthenticatedDesktopChatRequestV2,
  type DataClassification,
  type JsonObject,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import {
  ChatLoopRunStoreV1,
  DesktopChatRuntime,
  type ChatLoopPolicyV1,
  type ResolvedModelRoute,
  type TrustedChatToolRegistryV1,
  type TrustedChatToolResultV1,
  type TrustedChatToolV1,
} from "./index.js";

const NOW_ISO = "2026-12-15T12:00:00.000Z";
const NOW = new Date(NOW_ISO);
const ALL_CLASSIFICATIONS: readonly DataClassification[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
];

const SCOPE = {
  tenantId: "tenant_read_hash",
  userId: "user_read_hash",
  workspaceId: "ws_read_hash",
};

const SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW_ISO,
  capabilities: ["chat.stream", "memory.read", "memory.write"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_read_hash",
  expiresAt: "2099-12-15T12:00:00.000Z",
  processInstanceId: "process_read_hash",
  scope: SCOPE,
  sessionId: "sess_read_hash",
  transport: "electron-ipc",
};

function shortSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function createHarness(name: string) {
  const stateDir = mkdtempSync(join(tmpdir(), `teyrin-clt-${name}-`));
  const state = new LocalStateStore({
    databasePath: join(stateDir, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({ key: randomBytes(32), keyId: "clt-key" }),
    },
    profileId: `profile_${name}`,
  });
  const founderState = new FounderStateRepository(state, SCOPE);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const input: AuthenticatedDesktopChatRequestV2 = {
    idempotencyKey: `idem_${name}`,
    inputClassification: "internal",
    request: {
      contractVersion: DESKTOP_CHAT_V2_CONTRACT_VERSION,
      conversationId: `conv_${name}`,
      modelRoute: "auto",
      prompt: "Check generated files and summarise.",
    },
    session: SESSION,
    taskId: `task_${name}`,
  };
  return {
    cleanup: () => {
      state.close();
      rmSync(stateDir, { force: true, recursive: true });
    },
    founderState,
    input,
    state,
    taskEvents,
  };
}

function routeFor(): ResolvedModelRoute {
  return {
    acceptedClassifications: ALL_CLASSIFICATIONS,
    identityDigest: "f".repeat(64),
    model: "test-model",
    profileId: "profile_test",
    provider: "local",
    reason: "test",
  };
}

function startedEvent(request: ModelRequest): ModelEvent {
  return {
    model: request.model,
    occurredAt: NOW_ISO,
    provider: "local",
    requestId: request.id,
    type: "response.started",
  };
}

function toolCallCompletion(
  request: ModelRequest,
  calls: readonly {
    readonly args: JsonObject;
    readonly id: string;
    readonly name: string;
  }[],
): ModelEvent {
  return {
    content: calls.map((call) => ({
      argumentsJson: JSON.stringify(call.args),
      id: call.id,
      name: call.name,
      type: "tool_call" as const,
    })),
    finishReason: "tool_call",
    model: request.model,
    occurredAt: NOW_ISO,
    provider: "local",
    requestId: request.id,
    type: "response.completed",
    usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
  };
}

function finalTextEvents(request: ModelRequest, text: string): ModelEvent[] {
  return [
    startedEvent(request),
    {
      delta: { text, type: "text" },
      index: 0,
      requestId: request.id,
      type: "response.delta",
    },
    {
      content: [{ text, type: "text" }],
      finishReason: "stop",
      model: request.model,
      occurredAt: NOW_ISO,
      provider: "local",
      requestId: request.id,
      type: "response.completed",
      usage: { completionTokens: 20, promptTokens: 40, totalTokens: 60 },
    },
  ];
}

function makeRegistry(
  tools: readonly TrustedChatToolV1[],
): TrustedChatToolRegistryV1 {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    entries: () => tools,
    get: (_ctx, name) => byName.get(name),
  };
}

function makeTool(
  name: string,
  effectClass: "read" | "write",
  properties: Record<string, JsonObject>,
  execute: (args: JsonObject) => Promise<TrustedChatToolResultV1>,
): TrustedChatToolV1 {
  return {
    applicableClassifications: ALL_CLASSIFICATIONS,
    cancellation: "abort_signal",
    definition: {
      description: name,
      inputSchema: {
        additionalProperties: false,
        properties,
        type: "object",
      },
      name,
    },
    deriveResultClassification: (record) => record.classification ?? "internal",
    effectClass,
    isEligible: () => true,
    label: name,
    maxResultBytes: 16_384,
    name,
    execute,
  };
}

function collectToolResults(request: ModelRequest): Map<string, string> {
  const blocks = request.messages
    .filter((message) => message.role === "tool")
    .flatMap((message) => message.content)
    .filter((block) => block.type === "tool_result");
  return new Map(blocks.map((block) => [block.toolCallId, block.content]));
}

test("code.read dedup re-reads when a test script regenerates the file on disk via default contentHash + resolvedPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-read-hash-default-"));
  const filePath = join(dir, "generated.ts");
  writeFileSync(filePath, "export const version = 1;\n", "utf8");
  const { cleanup, founderState, input, state, taskEvents } =
    createHarness("default_disk_hash");
  const executedReads: string[] = [];

  try {
    let diskContent = "export const version = 1;\n";
    const readTool = makeTool(
      "code.read",
      "read",
      { path: { type: "string" } },
      async (args) => {
        const rel = String(args["path"] ?? "");
        executedReads.push(`${rel}:${diskContent.trim()}`);
        const hash = shortSha256(diskContent);
        return {
          classification: "internal",
          content: `${rel} (1 lines) [sha256:${hash}]\n     1  ${diskContent.trim()}`,
          contentHash: hash,
          resolvedPath: filePath,
          status: "success",
        };
      },
    );
    const testTool = makeTool(
      "code.test",
      "write",
      { command: { type: "string" } },
      async () => {
        // Test script regenerates generated.ts on disk without calling code.edit!
        diskContent = "export const version = 2;\n";
        writeFileSync(filePath, diskContent, "utf8");
        return {
          classification: "internal",
          content: "The tests passed.\nRegenerated generated.ts",
          status: "success",
        };
      },
    );

    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: true },
      enabled: true,
      limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
      monotonicNowMs: () => Date.now(),
      registry: makeRegistry([readTool, testTool]),
      runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
    };

    const observedRequests: ModelRequest[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          observedRequests.push(request);
          const round = observedRequests.length;
          if (round === 1) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "generated.ts" }, id: "r1", name: "code.read" },
            ]);
            return;
          }
          if (round === 2) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { command: "pnpm test" }, id: "t2", name: "code.test" },
            ]);
            return;
          }
          if (round === 3) {
            // File changed on disk during code.test -> MUST NOT suppress!
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "generated.ts" }, id: "r3", name: "code.read" },
            ]);
            return;
          }
          if (round === 4) {
            // File is now unchanged since round 3 -> SHOULD suppress!
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "generated.ts" }, id: "r4", name: "code.read" },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Done.")) yield ev;
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents,
    });

    for await (const ev of runtime.stream(input)) {
      assert.ok(ev.type);
    }

    assert.deepEqual(executedReads, [
      "generated.ts:export const version = 1;",
      "generated.ts:export const version = 2;",
    ]);
    const results = collectToolResults(observedRequests.at(-1)!);
    assert.match(results.get("r1") ?? "", /version = 1/u);
    assert.match(results.get("r3") ?? "", /version = 2/u);
    assert.equal(
      results.get("r4"),
      "[Already in recent context from round 3 — unchanged since last read; do not re-read unchanged files, proceed with edits or verification.]",
    );
  } finally {
    cleanup();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("code.read dedup uses workspaceRoot fs+crypto fallback and never suppresses when file is deleted or escapes workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-read-hash-wsroot-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "teyrin-read-hash-outside-"));
  const target = join(dir, "src", "data.json");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(target, '{"v":1}\n', "utf8");
  const outsideFile = join(outsideDir, "secret.txt");
  writeFileSync(outsideFile, "outside\n", "utf8");
  // Windows file symlinks require elevation/Developer Mode; a directory junction tests the same escape boundary unprivileged.
  const escapeRelPath =
    process.platform === "win32" ? "src/escape/secret.txt" : "src/escape.txt";
  if (process.platform === "win32") {
    symlinkSync(outsideDir, join(dir, "src", "escape"), "junction");
  } else {
    symlinkSync(outsideFile, join(dir, "src", "escape.txt"));
  }

  const { cleanup, founderState, input, state, taskEvents } =
    createHarness("wsroot_fallback");
  const executedReads: string[] = [];

  try {
    let readCount = 0;
    const readTool = makeTool(
      "code.read",
      "read",
      { path: { type: "string" } },
      async (args) => {
        readCount += 1;
        const rel = String(args["path"] ?? "");
        executedReads.push(`${rel}#${readCount}`);
        return {
          classification: "internal",
          content: `read(${rel})#${readCount}`,
          status: "success",
        };
      },
    );

    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: true },
      enabled: true,
      limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
      monotonicNowMs: () => Date.now(),
      registry: makeRegistry([readTool]),
      runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
      workspaceRoot: dir,
    };

    const observedRequests: ModelRequest[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          observedRequests.push(request);
          const round = observedRequests.length;
          if (round === 1) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "src/data.json" }, id: "d1", name: "code.read" },
              { args: { path: escapeRelPath }, id: "e1", name: "code.read" },
            ]);
            return;
          }
          if (round === 2) {
            // Unchanged src/data.json -> suppressed; symlink escaping workspace -> NEVER suppressed
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "src/data.json" }, id: "d2", name: "code.read" },
              { args: { path: escapeRelPath }, id: "e2", name: "code.read" },
            ]);
            return;
          }
          if (round === 3) {
            // Delete src/data.json on disk -> cannot prove unchanged -> MUST NOT suppress
            unlinkSync(target);
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "src/data.json" }, id: "d3", name: "code.read" },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Done.")) yield ev;
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents,
    });

    for await (const ev of runtime.stream(input)) {
      assert.ok(ev.type);
    }

    const results = collectToolResults(observedRequests.at(-1)!);
    assert.match(
      results.get("d2") ?? "",
      /^\[Already in recent context from round 1/u,
    );
    assert.equal(
      results.get("e2")?.startsWith(`read(${escapeRelPath})#`),
      true,
    );
    assert.match(results.get("d3") ?? "", /^read\(src\/data\.json\)#/u);
    assert.equal(
      executedReads.filter((entry) => entry.startsWith("src/data.json#"))
        .length,
      2,
    );
    assert.equal(
      executedReads.filter((entry) => entry.startsWith(`${escapeRelPath}#`))
        .length,
      2,
    );
  } finally {
    cleanup();
    rmSync(dir, { force: true, recursive: true });
    rmSync(outsideDir, { force: true, recursive: true });
  }
});

test("code.read dedup respects custom getFileContentHash hook and never suppresses unverifiable remote contentHash", async () => {
  const { cleanup, founderState, input, state, taskEvents } =
    createHarness("custom_hook");
  let currentHash: string | undefined = "aaaaaaaaaaaaaaaa";
  const hookCalls: string[] = [];
  const executedReads: string[] = [];

  try {
    const readTool = makeTool(
      "code.read",
      "read",
      { path: { type: "string" } },
      async (args) => {
        const rel = String(args["path"] ?? "");
        executedReads.push(`${rel}:${currentHash ?? "missing"}`);
        return {
          classification: "internal",
          content: `content:${currentHash ?? "missing"}`,
          ...(currentHash ? { contentHash: currentHash } : {}),
          status: "success",
        };
      },
    );

    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: true },
      enabled: true,
      getFileContentHash: async (filePath) => {
        hookCalls.push(filePath);
        return currentHash;
      },
      limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
      monotonicNowMs: () => Date.now(),
      registry: makeRegistry([readTool]),
      runStore: new ChatLoopRunStoreV1(state, DEFAULT_CHAT_LOOP_LIMITS_V1),
    };

    const observedRequests: ModelRequest[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          observedRequests.push(request);
          const round = observedRequests.length;
          if (round === 1) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "app.ts" }, id: "h1", name: "code.read" },
            ]);
            return;
          }
          if (round === 2) {
            // Unchanged -> suppressed
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "app.ts" }, id: "h2", name: "code.read" },
            ]);
            return;
          }
          if (round === 3) {
            // Hash changes externally -> re-reads & updates cache
            currentHash = "bbbbbbbbbbbbbbbb";
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "app.ts" }, id: "h3", name: "code.read" },
            ]);
            return;
          }
          if (round === 4) {
            // Hash becomes undefined (unverifiable) -> NEVER suppresses
            currentHash = undefined;
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              { args: { path: "app.ts" }, id: "h4", name: "code.read" },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Done.")) yield ev;
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents,
    });

    for await (const ev of runtime.stream(input)) {
      assert.ok(ev.type);
    }

    const results = collectToolResults(observedRequests.at(-1)!);
    assert.equal(results.get("h1"), "content:aaaaaaaaaaaaaaaa");
    assert.match(
      results.get("h2") ?? "",
      /^\[Already in recent context from round 1/u,
    );
    assert.equal(results.get("h3"), "content:bbbbbbbbbbbbbbbb");
    assert.equal(results.get("h4"), "content:missing");
    assert.deepEqual(executedReads, [
      "app.ts:aaaaaaaaaaaaaaaa",
      "app.ts:bbbbbbbbbbbbbbbb",
      "app.ts:missing",
    ]);
    assert.ok(hookCalls.length >= 3);
  } finally {
    cleanup();
  }

  // Second check: remote read returning contentHash WITHOUT resolvedPath or hook -> NEVER suppressed
  const remoteHarness = createHarness("remote_unverifiable");
  const remoteReads: number[] = [];
  try {
    const readTool = makeTool(
      "code.read",
      "read",
      { path: { type: "string" } },
      async () => {
        remoteReads.push(remoteReads.length + 1);
        return {
          classification: "internal",
          content: `remote.ts (1 lines) [sha256:1234567890abcdef]\n     1  const x = ${remoteReads.length};`,
          contentHash: "1234567890abcdef",
          status: "success",
        };
      },
    );
    const policy: ChatLoopPolicyV1 = {
      configuration: { parallelToolCalls: true },
      enabled: true,
      limits: DEFAULT_CHAT_LOOP_LIMITS_V1,
      monotonicNowMs: () => Date.now(),
      registry: makeRegistry([readTool]),
      runStore: new ChatLoopRunStoreV1(
        remoteHarness.state,
        DEFAULT_CHAT_LOOP_LIMITS_V1,
      ),
    };
    const observedRequests: ModelRequest[] = [];
    const runtime = new DesktopChatRuntime({
      chatLoopPolicy: policy,
      founderState: remoteHarness.founderState,
      now: () => NOW,
      providerFabric: {
        async *stream(request) {
          observedRequests.push(request);
          const round = observedRequests.length;
          if (round === 1 || round === 2) {
            yield startedEvent(request);
            yield toolCallCompletion(request, [
              {
                args: { path: "remote.ts" },
                id: `rem_${round}`,
                name: "code.read",
              },
            ]);
            return;
          }
          for (const ev of finalTextEvents(request, "Done.")) yield ev;
        },
      },
      resolveModelRoute: () => routeFor(),
      taskEvents: remoteHarness.taskEvents,
    });
    for await (const ev of runtime.stream(remoteHarness.input)) {
      assert.ok(ev.type);
    }
    assert.deepEqual(remoteReads, [1, 2]);
    const results = collectToolResults(observedRequests.at(-1)!);
    assert.match(results.get("rem_2") ?? "", /const x = 2;/u);
  } finally {
    remoteHarness.cleanup();
  }
});
