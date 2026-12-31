import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
  type ScheduleCreateRequestV1,
} from "@teyrin/contracts";
import type { TrustedChatToolV1 } from "@teyrin/chat-runtime";
import { LocalStateStore } from "@teyrin/local-state";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";
import {
  ScheduledTasksEngineV1,
  ScheduledTasksRepositoryV1,
} from "@teyrin/scheduler";

import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const scope = {
  tenantId: "tenant_p3_int",
  userId: "user_p3_int",
  workspaceId: "workspace_p3_int",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p3_int",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_p3_int",
  scope,
  sessionId: "session_p3_int",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

interface OpenAiCapturedBody {
  readonly messages?: readonly {
    readonly content?: unknown;
    readonly role?: string;
  }[];
  readonly model?: string;
  readonly tools?: readonly {
    readonly function?: { readonly name?: string };
    readonly name?: string;
  }[];
}

function openAiSseResponse(
  chunks: readonly Record<string, unknown>[],
  usage = { completion_tokens: 30, prompt_tokens: 120, total_tokens: 150 },
): Response {
  const lines = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model: String(chunks[0]?.["model"] ?? "deepseek-v4-flash"),
      usage,
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function textSseResponse(model: string, text: string): Response {
  return openAiSseResponse([
    {
      choices: [
        { delta: { content: text, role: "assistant" }, finish_reason: null },
      ],
      model,
    },
    {
      choices: [{ delta: {}, finish_reason: "stop" }],
      model,
    },
  ]);
}

function toolCallSseResponse(
  model: string,
  toolCalls: readonly {
    readonly args: Record<string, unknown>;
    readonly id: string;
    readonly name: string;
  }[],
): Response {
  return openAiSseResponse([
    {
      choices: [
        {
          delta: {
            role: "assistant",
            tool_calls: toolCalls.map((call, index) => ({
              function: {
                arguments: JSON.stringify(call.args),
                name: call.name,
              },
              id: call.id,
              index,
              type: "function",
            })),
          },
          finish_reason: null,
        },
      ],
      model,
    },
    {
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      model,
    },
  ]);
}

function toolNamesFromBody(body: OpenAiCapturedBody): readonly string[] {
  return (body.tools ?? [])
    .map((entry) => entry.function?.name ?? entry.name ?? "")
    .filter(Boolean);
}

test("FounderDesktopRuntime registers agents.run, restricts child subagents to read-only tools, and supports mid-run steerChatRun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-p3-int-"));
  const calls: OpenAiCapturedBody[] = [];
  let activeRunId: string | undefined;
  let steerAccepted: boolean | undefined;
  let readToolCalls = 0;

  const readOnlyTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: {
      description: "Read a mock project note.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          topic: { maxLength: 100, minLength: 1, type: "string" },
        },
        required: ["topic"],
        type: "object",
      },
      name: "notes.read",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    execute: async (args) => {
      readToolCalls += 1;
      return {
        classification: "internal",
        content: `Note about ${String(args["topic"] ?? "unknown")}: launch is Friday.`,
        status: "success",
      };
    },
    isEligible: () => true,
    label: "Reading project note…",
    maxResultBytes: 8_192,
    name: "notes.read",
  };

  const writeTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: {
      description: "Mutate a mock project note.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          body: { maxLength: 100, minLength: 1, type: "string" },
        },
        required: ["body"],
        type: "object",
      },
      name: "notes.write",
    },
    deriveResultClassification: () => "internal",
    effectClass: "write",
    execute: async () => ({
      classification: "internal",
      content: "written",
      status: "success",
    }),
    isEligible: () => true,
    label: "Writing project note…",
    maxResultBytes: 8_192,
    name: "notes.write",
  };

  // The app always has the account's own store, which knows every chat.
  const account = new Map<string, unknown>();
  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    {
      load: <T>(resource: string) => account.get(resource) as T | undefined,
      save: (resource, payload) => void account.set(resource, payload),
    },
    1,
    "project_alpha",
    {
      createBoundedProviderAdapter: ({
        policy,
      }: {
        readonly policy: ModelExecutionPolicyV2;
      }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_url, init) => {
            const parsed = JSON.parse(
              String(init?.body ?? "{}"),
            ) as OpenAiCapturedBody;
            calls.push(parsed);
            const names = toolNamesFromBody(parsed);
            const isParent = names.includes("agents__run");
            if (isParent) {
              const parentCallCount = calls.filter((entry) =>
                toolNamesFromBody(entry).includes("agents__run"),
              ).length;
              if (parentCallCount === 1) {
                return toolCallSseResponse("deepseek-chat", [
                  {
                    args: {
                      label: "Check launch date",
                      prompt: "Use notes.read to find the launch date.",
                    },
                    id: "call_subagent_1",
                    name: "agents__run",
                  },
                ]);
              }
              return textSseResponse(
                "deepseek-chat",
                "Launch is Friday; keeping it concise as steered.",
              );
            }
            // Child subagent call: verify read-only filtering & no nested agents.run
            const childCallCount = calls.filter(
              (entry) => !toolNamesFromBody(entry).includes("agents__run"),
            ).length;
            if (childCallCount === 1) {
              return toolCallSseResponse("deepseek-chat", [
                {
                  args: { topic: "launch" },
                  id: "call_note_1",
                  name: "notes__read",
                },
              ]);
            }
            return textSseResponse(
              "deepseek-chat",
              "Subagent found launch date: Friday.",
            );
          },
          policy,
        }),
      // Ollama offline: embedder must degrade cleanly to undefined without throwing.
      discoverOllamaModels: async () => {
        throw new Error("ECONNREFUSED");
      },
      encryption: testEncryption,
    },
  );

  try {
    await runtime.configureDeepSeek(
      ["test", "deepseek", "p3", "key"].join("-"),
    );
    assert.equal(runtime.steerChatRun("nonexistent_run", "hello"), false);

    let finalText = "";
    for await (const event of runtime.streamChat(
      {
        conversationId: "conv_p3_subagent_steer",
        prompt: "Delegate checking the launch date and summarize it.",
        routeId: "deepseek",
      },
      undefined,
      {
        onRunStarted: (runId) => {
          activeRunId = runId;
          steerAccepted = runtime.steerChatRun(
            runId,
            "Keep the final summary under 10 words.",
          );
        },
        tools: [readOnlyTool, writeTool],
      },
    )) {
      if (event.type === "chat.delta") finalText += event.content;
    }

    assert.ok(activeRunId, "onRunStarted must report durable runId");
    assert.equal(
      steerAccepted,
      true,
      "steerChatRun must accept a note for an active run",
    );
    assert.equal(
      runtime.steerChatRun(activeRunId, "too late"),
      false,
      "steerChatRun must return false once the run finishes",
    );
    assert.equal(readToolCalls, 1, "subagent must invoke read-only tool");
    assert.match(finalText, /Launch is Friday/u);
    assert.deepEqual(
      runtime.getConversationSummaries().map((entry) => entry.id),
      ["conv_p3_subagent_steer"],
      "a helper's working must not become one of the owner's chats",
    );

    // Parent calls advertise agents.run and both parent tools (encoded on wire).
    const parentCalls = calls.filter((entry) =>
      toolNamesFromBody(entry).includes("agents__run"),
    );
    assert.equal(parentCalls.length, 2);
    const parentRound1Tools = toolNamesFromBody(parentCalls[0]!);
    assert.ok(parentRound1Tools.includes("agents__run"));
    assert.ok(parentRound1Tools.includes("notes__read"));
    assert.ok(parentRound1Tools.includes("notes__write"));

    // Child subagent calls must NEVER advertise write tools or agents.run.
    const childCalls = calls.filter(
      (entry) => !toolNamesFromBody(entry).includes("agents__run"),
    );
    assert.equal(childCalls.length, 2);
    for (const childCall of childCalls) {
      const names = toolNamesFromBody(childCall);
      assert.ok(names.includes("notes__read"));
      assert.equal(names.includes("notes__write"), false);
      assert.equal(names.includes("agents__run"), false);
    }

    // Steering note must appear as a user message in parent Round 2.
    const parentRound2Messages = parentCalls[1]!.messages ?? [];
    assert.ok(
      parentRound2Messages.some(
        (msg) =>
          msg.role === "user" &&
          JSON.stringify(msg.content).includes(
            "Keep the final summary under 10 words.",
          ),
      ),
      "steering note must be injected into the next loop round",
    );
  } finally {
    runtime.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("FounderDesktopRuntime exposes ProjectDecision CRUD and attached scheduler getScheduleRunLogs/runScheduleNow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-p3-decisions-"));
  const schedulerStore = new LocalStateStore({
    databasePath: join(dir, "schedules.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: randomBytes(32),
        keyId: "p3-int-sched",
      }),
    },
    profileId: "p3-int-sched",
  });

  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    undefined,
    1,
    "project_alpha",
    {
      createBoundedProviderAdapter: ({
        policy,
      }: {
        readonly policy: ModelExecutionPolicyV2;
      }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async () =>
            textSseResponse("deepseek-v4-flash", "Morning briefing ready."),
          policy,
        }),
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );

  try {
    await runtime.configureDeepSeek(
      ["test", "deepseek", "p3", "sched"].join("-"),
    );

    // 1. ProjectDecision CRUD pass-through
    assert.deepEqual(runtime.listProjectDecisions(), []);
    const saved = runtime.saveProjectDecision({
      decision: "Use SQLite encrypted local-state for project decisions.",
      rationale: "Keeps decisions offline-first and AEAD-authenticated.",
      sourceConversationId: "conv_dec_1",
      title: "Decision persistence",
    });
    assert.equal(saved.projectId, "project_alpha");
    assert.equal(saved.status, "active");

    const listed = runtime.listProjectDecisions();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, saved.id);

    const updated = runtime.saveProjectDecision({
      decision: saved.decision,
      id: saved.id,
      rationale: "Updated rationale.",
      status: "superseded",
      title: saved.title,
    });
    assert.equal(updated.status, "superseded");
    assert.equal(runtime.deleteProjectDecision(saved.id), true);
    assert.equal(runtime.deleteProjectDecision(saved.id), false);
    assert.deepEqual(runtime.listProjectDecisions(), []);

    // 2. Attached ScheduledTasksEngineV1 pass-through
    assert.throws(
      () => runtime.getScheduleRunLogs("sched_missing"),
      /not attached/u,
    );

    const repository = new ScheduledTasksRepositoryV1(schedulerStore, scope);
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: session.deviceId, online: true }),
      executor: runtime.createScheduledTaskExecutor(),
      repository,
    });
    runtime.attachScheduledTaskEngine(engine);

    const createReq: ScheduleCreateRequestV1 = {
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 60_000,
        maxRunsPerDay: 5,
      },
      cadence: { kind: "daily", localTime: "08:00" },
      idempotencyKey: "daily_briefing_schedule_p3",
      missedRunPolicy: "coalesce",
      modelRouteId: "deepseek",
      name: "Daily briefing",
      privacyCeiling: "public",
      prompt: "Write a short morning briefing.",
      requiresLocalDevice: false,
      sourceIds: [],
      taskCapability: "analyse",
      timeZone: "Europe/London",
    };
    const schedule = repository.create(createReq);
    const runResult = await runtime.runScheduleNow(schedule.scheduleId);
    assert.equal(runResult.run.status, "completed");
    assert.match(runResult.log.outputSummary ?? "", /Morning briefing ready/u);

    const logs = runtime.getScheduleRunLogs(schedule.scheduleId, 10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.runId, runResult.run.runId);
  } finally {
    runtime.close();
    schedulerStore.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
