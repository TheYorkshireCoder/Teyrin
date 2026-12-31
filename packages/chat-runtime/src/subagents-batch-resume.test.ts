import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelEvent,
  type ModelRequest,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import { TransactionalTaskEventStoreV2 } from "@teyrin/task-runtime";

import { createSubagentToolsV1 } from "./index.js";
import { describeHelperProgress } from "./subagents.js";

const NOW_ISO = "2026-12-26T12:00:00.000Z";

const scope = {
  tenantId: "tenant_batch",
  userId: "user_batch",
  workspaceId: "workspace_batch",
};

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: NOW_ISO,
  capabilities: ["chat.stream"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_batch",
  expiresAt: "2099-12-26T12:00:00.000Z",
  processInstanceId: "proc_batch",
  scope,
  sessionId: "session_batch",
  transport: "electron-ipc",
};

test("agents.run batchId skips completed items on retry without re-running or re-billing them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-subagent-batch-"));
  const key = randomBytes(32);
  const state = new LocalStateStore({
    databasePath: join(dir, "state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "k1" }) },
    profileId: "batch-test",
  });
  const founderState = new FounderStateRepository(state, scope);
  const taskEvents = new TransactionalTaskEventStoreV2(state);
  const callsByPrompt = new Map<string, number>();
  let failItem3 = true;

  const tools = createSubagentToolsV1({
    founderState,
    inputClassification: "internal",
    localState: state,
    maxConcurrent: 1,
    parentRegistry: {
      entries: () => [],
      get: () => undefined,
    },
    providerFabric: {
      async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
        const userText = request.messages
          .flatMap((m) => m.content)
          .filter(
            (b): b is { readonly text: string; readonly type: "text" } =>
              b.type === "text",
          )
          .map((b) => b.text)
          .join("\n");
        const label = userText.includes("Item 1")
          ? "Item 1"
          : userText.includes("Item 2")
            ? "Item 2"
            : "Item 3";
        callsByPrompt.set(label, (callsByPrompt.get(label) ?? 0) + 1);
        yield {
          model: request.model,
          occurredAt: NOW_ISO,
          provider: "batch-provider",
          requestId: request.id,
          type: "response.started",
        };
        if (label === "Item 3" && failItem3) {
          yield {
            error: {
              code: "unavailable",
              message: "temporary supplier blip",
              retryable: false,
            },
            occurredAt: NOW_ISO,
            requestId: request.id,
            type: "response.failed",
          };
          return;
        }
        yield {
          content: [{ text: `Done ${label}`, type: "text" }],
          finishReason: "stop",
          model: request.model,
          occurredAt: NOW_ISO,
          provider: "batch-provider",
          requestId: request.id,
          type: "response.completed",
          usage: { completionTokens: 5, promptTokens: 10, totalTokens: 15 },
        };
      },
    },
    resolveModelRoute: () => ({
      identityDigest: createHash("sha256")
        .update("p:batch-model")
        .digest("hex"),
      model: "batch-model",
      profileId: "profile_batch",
      provider: "batch-provider",
      reason: "Batch test route.",
    }),
    session,
    taskEvents,
  });

  const agentsRun = tools[0]!;
  const tasks = [
    { id: "t1", prompt: "Process Item 1" },
    { id: "t2", prompt: "Process Item 2" },
    { id: "t3", prompt: "Process Item 3" },
  ];

  // Attempt 1: Items 1 & 2 succeed, Item 3 fails.
  const first = await agentsRun.execute(
    { batchId: "quote_batch_1", tasks },
    undefined,
    { toolCallId: "tc1" },
  );
  const firstPayload = JSON.parse(first.content) as {
    readonly completed: number;
    readonly failed: number;
    readonly results: readonly {
      readonly id: string;
      readonly status: string;
    }[];
  };
  assert.equal(firstPayload.completed, 2);
  assert.equal(firstPayload.failed, 1);
  assert.equal(callsByPrompt.get("Item 1"), 1);
  assert.equal(callsByPrompt.get("Item 2"), 1);
  assert.equal(callsByPrompt.get("Item 3"), 1);

  // Attempt 2: Retry with same batchId -> Items 1 & 2 are reused (0 extra calls), Item 3 runs once and succeeds!
  failItem3 = false;
  const second = await agentsRun.execute(
    { batchId: "quote_batch_1", tasks },
    undefined,
    { toolCallId: "tc2" },
  );
  const secondPayload = JSON.parse(second.content) as {
    readonly completed: number;
    readonly failed: number;
    readonly results: readonly {
      readonly id: string;
      readonly reused?: boolean;
      readonly status: string;
    }[];
  };
  assert.equal(secondPayload.completed, 3);
  assert.equal(secondPayload.failed, 0);
  assert.equal(secondPayload.results[0]?.reused, true);
  assert.equal(secondPayload.results[1]?.reused, true);
  assert.equal(secondPayload.results[2]?.reused, undefined);
  assert.equal(callsByPrompt.get("Item 1"), 1);
  assert.equal(callsByPrompt.get("Item 2"), 1);
  assert.equal(callsByPrompt.get("Item 3"), 2);
});

test("helper progress names who is still working", () => {
  const tasks = ["Notion", "Obsidian", "Apple Notes"].map((label) => ({
    label,
    prompt: `Look into ${label}`,
  }));
  assert.equal(
    describeHelperProgress(tasks, new Set(tasks)),
    "Notion, Obsidian, Apple Notes",
  );
  assert.equal(
    describeHelperProgress(tasks, new Set(tasks.slice(2))),
    "2 of 3 done, still on Apple Notes",
  );
  assert.equal(describeHelperProgress(tasks, new Set()), "3 of 3 done");
  const unnamed = [{ prompt: "a" }, { prompt: "b" }];
  assert.equal(
    describeHelperProgress(unnamed, new Set(unnamed)),
    "2 helpers at once",
  );
});
