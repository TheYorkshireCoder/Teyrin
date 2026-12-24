import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import type { TrustedChatToolV1 } from "@teyrin/chat-runtime";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import {
  FounderDesktopRuntime,
  formatRedactedPreview,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const scope = {
  tenantId: "tenant_p4_persist",
  userId: "user_p4_persist",
  workspaceId: "workspace_p4_persist",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-26T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p4_persist",
  expiresAt: "2099-11-26T12:00:00.000Z",
  processInstanceId: "process_p4_persist",
  scope,
  sessionId: "session_p4_persist",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function openAiSseResponse(
  chunks: readonly Record<string, unknown>[],
  usage = { completion_tokens: 45, prompt_tokens: 180, total_tokens: 225 },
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

test("formatRedactedPreview redacts secret fields and token patterns", () => {
  const syntheticApiKey = ["sk", "fixturesecret1234567890"].join("-");
  const syntheticJwt = [
    "eyJhbGciOiJIUzI1NiJ9",
    "fixturepayload",
    "fixturesig",
  ].join(".");
  const preview = formatRedactedPreview(
    {
      apiKey: syntheticApiKey,
      note: `Authorization Bearer ${syntheticJwt}`,
      query: "release notes",
    },
    300,
  );
  assert.ok(preview);
  assert.doesNotMatch(preview, /fixturesecret/);
  assert.doesNotMatch(preview, /fixturepayload/);
  assert.match(preview, /release notes/);
  assert.match(preview, /\[redacted\]/);
});

test("streamChat emits live thinking + enriched tool progress and persists toolSteps, thinking, route, and author across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-p4-persist-"));
  let round = 0;

  const createAdapter = ({
    policy,
  }: {
    readonly policy: ModelExecutionPolicyV2;
  }) =>
    createBoundedProviderAdapter({
      fetchImplementation: async () => {
        round += 1;
        if (round === 1) {
          return openAiSseResponse([
            {
              choices: [
                {
                  delta: {
                    reasoning_content: "Let me inspect the roadmap note first.",
                    role: "assistant",
                  },
                  finish_reason: null,
                },
              ],
              model: "deepseek-v4-flash",
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        function: {
                          arguments: JSON.stringify({
                            apiKey: ["sk", "fixturevalue123456789"].join("-"),
                            topic: "q4-launch",
                          }),
                          name: "notes.lookup",
                        },
                        id: "call_notes_1",
                        index: 0,
                        type: "function",
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
              model: "deepseek-v4-flash",
            },
            {
              choices: [{ delta: {}, finish_reason: "tool_calls" }],
              model: "deepseek-v4-flash",
            },
          ]);
        }
        return openAiSseResponse([
          {
            choices: [
              {
                delta: {
                  reasoning_content: " Found the launch date.",
                  role: "assistant",
                },
                finish_reason: null,
              },
            ],
            model: "deepseek-v4-flash",
          },
          {
            choices: [
              {
                delta: {
                  content: "Q4 launch is scheduled for 15 December.",
                },
                finish_reason: null,
              },
            ],
            model: "deepseek-v4-flash",
          },
          {
            choices: [{ delta: {}, finish_reason: "stop" }],
            model: "deepseek-v4-flash",
          },
        ]);
      },
      policy,
    });

  const lookupTool: TrustedChatToolV1 = {
    applicableClassifications: ["public", "internal", "confidential"],
    cancellation: "abort_signal",
    definition: {
      description: "Look up an internal note.",
      inputSchema: {
        additionalProperties: false,
        properties: {
          apiKey: { maxLength: 100, type: "string" },
          topic: { maxLength: 100, minLength: 1, type: "string" },
        },
        required: ["topic"],
        type: "object",
      },
      name: "notes.lookup",
    },
    deriveResultClassification: () => "internal",
    effectClass: "read",
    execute: async (args) => ({
      classification: "internal",
      content: `Topic ${String(args["topic"])}: Q4 launch is 15 December.`,
      status: "success",
    }),
    isEligible: () => true,
    label: "Reading notes…",
    maxResultBytes: 8_192,
    name: "notes.lookup",
  };

  try {
    const first = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    await first.configureDeepSeek(
      ["sk", "test", "deepseek", "fixture", "1234567890"].join("-"),
    );
    first.setMonthlySpendAlert(2500);
    assert.deepEqual(first.getMonthlySpendAlert(), { thresholdUsdCents: 2500 });

    const conversationId = "conv_p4_rich_1";
    const execution = first.prepareChatExecution({
      author: "collaborator",
      conversationId,
      prompt: "When is the Q4 launch?",
      routeId: "deepseek",
    });

    const events: FounderChatStreamEventV1[] = [];
    for await (const event of first.streamChat(
      {
        author: "collaborator",
        conversationId,
        prompt: "When is the Q4 launch?",
        routeId: "deepseek",
      },
      undefined,
      {
        execution,
        tools: [lookupTool],
      },
    )) {
      events.push(event);
    }

    // Monotonic sequence numbers across all yielded events.
    assert.ok(events.length > 0);
    for (let index = 1; index < events.length; index += 1) {
      assert.equal(
        events[index]!.sequence,
        events[index - 1]!.sequence + 1,
        "stream events must carry strictly monotonic sequence IDs",
      );
    }

    const thinkingEvents = events.filter(
      (event) => event.type === "chat.thinking_delta",
    );
    assert.ok(
      thinkingEvents.length >= 1,
      "expected live thinking_delta events",
    );

    const proposedToolProgress = events.filter(
      (event) =>
        event.type === "chat.tool_progress" &&
        event.toolProgress?.phase === "proposed",
    );
    assert.equal(
      proposedToolProgress.length,
      0,
      "un-ID'd proposed tool_progress events must not be emitted as duplicate cards",
    );

    const runningToolProgress = events.find(
      (event) =>
        event.type === "chat.tool_progress" &&
        event.toolProgress?.phase === "running",
    );
    assert.ok(
      runningToolProgress &&
        runningToolProgress.type === "chat.tool_progress" &&
        runningToolProgress.toolProgress?.id,
    );

    const completedToolProgress = events.find(
      (event) =>
        event.type === "chat.tool_progress" &&
        event.toolProgress?.phase === "completed",
    );
    assert.ok(
      completedToolProgress &&
        completedToolProgress.type === "chat.tool_progress",
    );
    assert.equal(
      runningToolProgress.toolProgress?.id,
      completedToolProgress.toolProgress?.id,
      "running and completed tool_progress events must carry the exact same toolCallId",
    );
    assert.equal(completedToolProgress.toolProgress?.toolName, "notes.lookup");
    assert.equal(completedToolProgress.toolProgress?.status, "completed");
    assert.equal(
      typeof completedToolProgress.toolProgress?.durationMs,
      "number",
    );
    assert.doesNotMatch(
      completedToolProgress.toolProgress?.argsPreview ?? "",
      /fixturevalue/,
      "argsPreview must redact secrets",
    );
    assert.match(
      completedToolProgress.toolProgress?.outputPreview ?? "",
      /15 December/,
    );

    const summary = first.usageSummary();
    assert.equal(summary.today.requests, 1);
    assert.equal(summary.month.requests, 1);
    assert.equal(summary.thirtyDays.length, 30);

    first.close();

    // Simulate full application restart with a fresh runtime over the same directory.
    const restarted = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    try {
      assert.deepEqual(restarted.getMonthlySpendAlert(), {
        thresholdUsdCents: 2500,
      });

      const conversation = await restarted.getConversation(conversationId);
      assert.equal(conversation.runs.length, 1);
      const persistedRun = conversation.runs[0]!;
      assert.equal(persistedRun.author, "collaborator");
      assert.equal(persistedRun.route?.providerId, "deepseek");
      assert.equal(persistedRun.route?.model, "deepseek-flash");
      assert.equal(persistedRun.route?.displayName, "DeepSeek");
      assert.ok(
        persistedRun.thinking?.includes(
          "Let me inspect the roadmap note first.",
        ),
      );
      assert.ok(persistedRun.thinking?.includes("Found the launch date."));
      assert.equal(persistedRun.toolSteps?.length, 1);
      const step = persistedRun.toolSteps![0]!;
      assert.ok(step.id.length > 0);
      assert.equal(step.id, completedToolProgress.toolProgress?.id);
      assert.equal(step.name, "notes.lookup");
      assert.equal(step.status, "completed");
      assert.equal(step.round, 1);
      assert.doesNotMatch(step.argsPreview ?? "", /fixturevalue/);
      assert.match(step.outputPreview ?? "", /15 December/);

      // Preflight check works quickly without network calls.
      const preflightNormal = await restarted.preflightChat({
        conversationId,
        prompt: "Summarise the launch checklist.",
        routeId: "deepseek",
      });
      assert.equal(
        preflightNormal.routeDisplayName,
        "DeepSeek · DeepSeek V4.1 Flash",
      );
      assert.ok(preflightNormal.estimatedTokens > 0);
      assert.deepEqual(preflightNormal.warnings, []);

      // Preflight warns when a restricted secret is pasted with only cloud providers configured.
      const syntheticRestrictedKey = [
        "sk",
        "live",
        "1234567890abcdef1234567890",
      ].join("-");
      const preflightRestricted = await restarted.preflightChat({
        conversationId,
        prompt: `Here is my API key: ${syntheticRestrictedKey}`,
        routeId: "auto",
      });
      assert.ok(
        preflightRestricted.warnings.some((warning) =>
          /restricted/iu.test(warning),
        ),
        `expected restricted warning, got: ${JSON.stringify(preflightRestricted.warnings)}`,
      );
    } finally {
      restarted.close();
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
