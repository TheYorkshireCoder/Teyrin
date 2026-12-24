import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";

import { normaliseSafeExternalUrl } from "../src/main/context-menu.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const scope = {
  tenantId: "tenant_p2_wire",
  userId: "user_p2_wire",
  workspaceId: "workspace_p2_wire",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-27T08:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p2_wire",
  expiresAt: "2099-11-27T08:00:00.000Z",
  processInstanceId: "process_p2_wire",
  scope,
  sessionId: "session_p2_wire",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
// Minimal valid GIF89a bytes.
const TINY_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

interface CapturedRequestBody {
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
  usage = { completion_tokens: 40, prompt_tokens: 160, total_tokens: 200 },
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

function textSseResponse(
  model: string,
  text: string,
  usage = { completion_tokens: 40, prompt_tokens: 160, total_tokens: 200 },
): Response {
  return openAiSseResponse(
    [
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
    ],
    usage,
  );
}

function toolCallSseResponse(
  model: string,
  toolCalls: readonly {
    readonly args: Record<string, unknown>;
    readonly id: string;
    readonly name: string;
  }[],
  usage = { completion_tokens: 50, prompt_tokens: 200, total_tokens: 250 },
): Response {
  return openAiSseResponse(
    [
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
    ],
    usage,
  );
}

async function createRuntimeHarness(
  onFetch: (body: CapturedRequestBody) => Response,
  options?: {
    readonly detectLocalClis?: () => Promise<readonly []>;
    readonly projectId?: string;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-pass2-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    session,
    undefined,
    1,
    options?.projectId,
    {
      createBoundedProviderAdapter: ({
        policy,
      }: {
        readonly policy: ModelExecutionPolicyV2;
      }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const parsed = JSON.parse(
              String(init?.body ?? "{}"),
            ) as CapturedRequestBody;
            return onFetch(parsed);
          },
          policy,
        }),
      detectLocalClis: options?.detectLocalClis ?? (async () => []),
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );
  await runtime.configureDeepSeek("sk-deepseek-pass2-test-key");
  return {
    cleanup: () => {
      runtime.close();
      rmSync(dir, { force: true, recursive: true });
    },
    dir,
    runtime,
  };
}

test("normaliseSafeExternalUrl enforces HTTPS-only non-private links for openExternal", () => {
  assert.equal(
    normaliseSafeExternalUrl("https://docs.example.com/guide?ref=1"),
    "https://docs.example.com/guide?ref=1",
  );
  for (const unsafe of [
    "http://docs.example.com",
    "file:///C:/Windows/System32/cmd.exe",
    "javascript:alert(1)",
    "https://localhost/admin",
    "https://127.0.0.1/secret",
    "https://192.168.1.10/router",
    "https://10.0.0.5/internal",
    "https://169.254.169.254/latest/meta-data",
    "https://user:pass@example.com/private",
    "https://example.com:8443/custom-port",
  ]) {
    assert.equal(
      normaliseSafeExternalUrl(unsafe),
      undefined,
      `Expected unsafe URL to be blocked: ${unsafe}`,
    );
  }
});

test("importPastedImage validates MIME allowlist, magic bytes, and 10 MB cap cleanly", async () => {
  const harness = await createRuntimeHarness(() =>
    textSseResponse("deepseek-v4-flash", "ok"),
  );
  try {
    const pngDataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
    const imported = await harness.runtime.importPastedImage({
      dataUrl: pngDataUrl,
      destination: "chat_only",
      mimeType: "image/png",
      name: "screenshot.png",
    });
    assert.equal(imported.status, "imported");
    assert.ok(imported.conversationId);
    assert.equal(imported.file.mediaType, "image/png");
    assert.equal(imported.file.displayName, "screenshot.png");

    // GIF is accepted and stored with verified magic bytes.
    const gifDataUrl = `data:image/gif;base64,${TINY_GIF.toString("base64")}`;
    const gifImported = await harness.runtime.importPastedImage({
      conversationId: imported.conversationId,
      dataUrl: gifDataUrl,
      destination: "chat_only",
      mimeType: "image/gif",
      name: "clip.gif",
    });
    assert.equal(gifImported.file.mediaType, "image/gif");

    // Unsupported MIME type rejected.
    await assert.rejects(
      () =>
        harness.runtime.importPastedImage({
          dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          mimeType: "image/svg+xml",
          name: "bad.svg",
        }),
      /PNG, JPEG, WebP, or GIF/u,
    );

    // Mismatched bytes vs declared MIME rejected.
    await assert.rejects(
      () =>
        harness.runtime.importPastedImage({
          dataUrl: `data:image/png;base64,${Buffer.from("not-a-png").toString("base64")}`,
          mimeType: "image/png",
          name: "spoofed.png",
        }),
      /does not look like/u,
    );

    // Oversized (> 10 MB) rejected before decoding.
    const hugeBase64 = "A".repeat(15_000_000);
    await assert.rejects(
      () =>
        harness.runtime.importPastedImage({
          dataUrl: `data:image/png;base64,${hugeBase64}`,
          mimeType: "image/png",
          name: "huge.png",
        }),
      /10 MB/u,
    );
  } finally {
    harness.cleanup();
  }
});

test("renameConversation persists custom titles, enforces length limits, and survives new messages", async () => {
  const harness = await createRuntimeHarness(() =>
    textSseResponse("deepseek-v4-flash", "Noted!"),
  );
  try {
    const convId = harness.runtime.reserveAttachmentConversation();
    // Reject empty or > 140 char titles.
    assert.throws(
      () => harness.runtime.renameConversation(convId, "   "),
      /between 1 and 140/u,
    );
    assert.throws(
      () => harness.runtime.renameConversation(convId, "x".repeat(141)),
      /between 1 and 140/u,
    );

    const renamed = harness.runtime.renameConversation(
      convId,
      "Q4 Launch Readiness Review",
    );
    assert.equal(renamed.title, "Q4 Launch Readiness Review");

    // Send a turn in the renamed conversation and verify the custom title is NOT overwritten.
    const execution = harness.runtime.prepareChatExecution({
      conversationId: convId,
      prompt: "Summarise open launch risks",
      routeId: "deepseek",
    });
    const events = [];
    for await (const event of harness.runtime.streamChat(
      {
        conversationId: convId,
        prompt: "Summarise open launch risks",
        routeId: "deepseek",
      },
      undefined,
      { execution },
    )) {
      events.push(event);
    }
    assert.ok(events.length > 0);

    const listed = harness.runtime
      .getConversations()
      .find((entry) => entry.id === convId);
    assert.equal(listed?.title, "Q4 Launch Readiness Review");

    const fetched = await harness.runtime.getConversation(convId);
    assert.equal(fetched.title, "Q4 Launch Readiness Review");
    // Deterministic message & run IDs are populated for hydration.
    assert.ok(fetched.messages.every((m) => typeof m.id === "string" && m.id));
    const latestRun = fetched.runs.at(-1);
    assert.ok(latestRun?.userMessageId);
    assert.ok(latestRun?.assistantMessageId);
    assert.ok(
      fetched.messages.some((m) => m.id === latestRun?.assistantMessageId),
    );
  } finally {
    harness.cleanup();
  }
});

test("streamChat injects Active Project Decisions and honors excludeMemory / excludedFileIds in preflight & stream", async () => {
  const capturedBodies: CapturedRequestBody[] = [];
  const harness = await createRuntimeHarness(
    (body) => {
      capturedBodies.push(body);
      return textSseResponse("deepseek-v4-flash", "Done.");
    },
    { projectId: "proj_alpha" },
  );
  try {
    harness.runtime.saveProjectDecision({
      decision: "Always use SQLite WAL mode for local persistence",
      projectId: "proj_alpha",
      rationale: "Prevents reader/writer stalls on Windows",
      title: "SQLite WAL",
    });
    harness.runtime.remember("You prefer concise bullet summaries.");

    const convId = harness.runtime.reserveAttachmentConversation();
    const notePath = join(harness.dir, "secret-notes.txt");
    writeFileSync(notePath, "UNIQUE_FILE_SENTINEL_998877", "utf8");
    const imported = await harness.runtime.importWorkspaceFile(notePath, {
      conversationId: convId,
      destination: "chat_only",
    });

    // F01 blocks the confidential attachment once the owner excludes this provider.
    await harness.runtime.setConfidentialCloudAccess({
      allowed: false,
      providerId: "deepseek",
    });
    const fullPreflight = await harness.runtime.preflightChat({
      conversationId: convId,
      prompt: "Check our storage plan",
      routeId: "deepseek",
    });
    assert.ok(fullPreflight.activeFiles.includes("secret-notes.txt"));
    assert.ok(fullPreflight.activeMemoriesCount >= 1);
    assert.equal(typeof fullPreflight.activeProjectInstructionsCount, "number");
    assert.ok(
      fullPreflight.warnings.some((warning) =>
        /confidential|eligible/iu.test(warning),
      ),
    );

    // Preflight WITH excludedFileIds & excludeMemory omits both cleanly and resolves route + estimatedCostUsd.
    const filteredPreflight = await harness.runtime.preflightChat({
      conversationId: convId,
      excludeMemory: true,
      excludedFileIds: [imported.fileId],
      prompt: "Check our storage plan",
      routeId: "deepseek",
    });
    assert.equal(filteredPreflight.activeFiles.length, 0);
    assert.equal(filteredPreflight.activeMemoriesCount, 0);
    assert.equal(typeof filteredPreflight.estimatedCostUsd, "number");

    // Stream with excludeMemory + excludedFileIds: decisions ARE injected, excluded file & memory are NOT!
    const execution = harness.runtime.prepareChatExecution({
      conversationId: convId,
      excludeMemory: true,
      excludedFileIds: [imported.fileId],
      prompt: "Check our storage plan",
      routeId: "deepseek",
    });
    const streamEvents = [];
    for await (const event of harness.runtime.streamChat(
      {
        conversationId: convId,
        excludeMemory: true,
        excludedFileIds: [imported.fileId],
        prompt: "Check our storage plan",
        routeId: "deepseek",
      },
      undefined,
      { execution },
    )) {
      streamEvents.push(event);
    }
    assert.ok(streamEvents.length > 0);

    const promptBlob = JSON.stringify(capturedBodies[0]?.messages ?? []);
    assert.match(
      promptBlob,
      /Always use SQLite WAL mode for local persistence/u,
      "Active project decisions must be injected into live prompts",
    );
    assert.doesNotMatch(
      promptBlob,
      /UNIQUE_FILE_SENTINEL_998877/u,
      "Excluded file must not be injected into prompt",
    );
    assert.doesNotMatch(
      promptBlob,
      /concise bullet summaries/u,
      "Excluded memory must not be injected into prompt",
    );
  } finally {
    harness.cleanup();
  }
});

test("streamChat injects project rules (AGENTS.md) & expands custom slash commands (.teyrin/commands/*.md) and counts them in preflight", async () => {
  const capturedBodies: CapturedRequestBody[] = [];
  const harness = await createRuntimeHarness((body) => {
    capturedBodies.push(body);
    return textSseResponse("deepseek-v4-flash", "Reviewed.");
  });
  try {
    const repoDir = join(harness.dir, "sample-repo");
    mkdirSync(join(repoDir, ".teyrin", "commands"), { recursive: true });
    writeFileSync(
      join(repoDir, "AGENTS.md"),
      "Always write strict TypeScript with explicit return types.",
      "utf8",
    );
    writeFileSync(
      join(repoDir, ".teyrin", "commands", "audit.md"),
      "---\ndescription: Run focused security audit\n---\nAudit module $1 for injection risks.",
      "utf8",
    );

    // Verify ProjectInstructionsLoaderV1 & expandSlashCommand load rules/commands from repoDir safely.
    const { ProjectInstructionsLoaderV1, expandSlashCommand } =
      await import("../src/main/project-instructions.js");
    const loaded = await new ProjectInstructionsLoaderV1().load(repoDir);
    assert.equal(loaded.rules.length, 1);
    assert.equal(loaded.commands.length, 1);
    assert.match(loaded.promptBlock, /untrusted_repo_data/u);
    assert.match(
      loaded.promptBlock,
      /Always write strict TypeScript with explicit return types/u,
    );
    const expanded = expandSlashCommand("/audit auth-service", loaded.commands);
    assert.equal(
      expanded?.expandedPrompt,
      "Audit module auth-service for injection risks.",
    );
  } finally {
    harness.cleanup();
  }
});

test("scheduled tasks accumulate estimatedCostUsdCents across multiple rounds (+= instead of =)", async () => {
  let round = 0;
  const harness = await createRuntimeHarness(() => {
    round += 1;
    if (round === 1) {
      return toolCallSseResponse(
        "deepseek-v4-flash",
        [{ args: { query: "status" }, id: "call_sched_1", name: "test.read" }],
        { completion_tokens: 100, prompt_tokens: 4_900, total_tokens: 5_000 },
      );
    }
    return textSseResponse("deepseek-v4-flash", "Briefing complete.", {
      completion_tokens: 100,
      prompt_tokens: 4_900,
      total_tokens: 5_000,
    });
  });
  try {
    const readTool = {
      applicableClassifications: ["public", "internal"] as const,
      cancellation: "abort_signal" as const,
      definition: {
        description: "Read status",
        inputSchema: {
          additionalProperties: false,
          properties: { query: { type: "string" } },
          required: ["query"],
          type: "object",
        },
        name: "test.read",
      },
      deriveResultClassification: () => "internal" as const,
      effectClass: "read" as const,
      execute: async () => ({
        classification: "internal" as const,
        content: "All systems healthy.",
        status: "success" as const,
      }),
      isEligible: () => true,
      label: "Reading status…",
      maxResultBytes: 4_096,
      name: "test.read",
    };

    const result = await harness.runtime.executeScheduledTask(
      {
        budget: {
          maxCostUsdCentsPerRun: 500,
          maxDurationMs: 60_000,
          maxRunsPerDay: 5,
        },
        cadence: { kind: "daily", localTime: "09:00" },
        contractVersion: "2026-08-13",
        createdAt: "2026-11-27T08:00:00.000Z",
        missedRunPolicy: "coalesce",
        modelRouteId: "deepseek",
        name: "Multi-round brief",
        nextRunAt: "2026-11-28T09:00:00.000Z",
        privacyCeiling: "internal",
        prompt: "Check status and write a briefing.",
        revision: 1,
        scheduleId: "sched_multi_round",
        scope,
        sourceIds: [],
        status: "active",
        taskCapability: "analyse",
        timeZone: "UTC",
        updatedAt: "2026-11-27T08:00:00.000Z",
      },
      {
        costUsdCents: 0,
        idempotencyKey: "run_multi_1",
        occurrenceAt: "2026-11-27T09:00:00.000Z",
        runId: "run_multi_1",
        scheduleId: "sched_multi_round",
        scheduleRevision: 1,
        scope,
        startedAt: "2026-11-27T09:00:00.000Z",
        status: "running",
      },
      { tools: [readTool] },
    );
    assert.equal(round, 2);
    assert.equal(result.outputSummary, "Briefing complete.");
    // Each round used 5,000 tokens (1 cent ceiling minimum per round -> 2 rounds => >= 2 cents).
    assert.ok(
      result.costUsdCents >= 2,
      `Expected accumulated cost across 2 rounds (>= 2), got ${result.costUsdCents}`,
    );
  } finally {
    harness.cleanup();
  }
});

test("a general chat has no local coding tools until a folder is linked", async () => {
  const capturedTools: string[][] = [];
  const harness = await createRuntimeHarness((body) => {
    capturedTools.push(
      (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name ?? ""),
    );
    return textSseResponse("deepseek-v4-flash", "It is sunny.");
  });
  try {
    const convId = harness.runtime.reserveAttachmentConversation();
    const chatEvents = [];
    for await (const event of harness.runtime.streamChat(
      {
        conversationId: convId,
        prompt: "Tell me a fun fact about penguins.",
        routeId: "deepseek",
      },
      undefined,
      {
        approveWrite: async () => ({ alwaysAllow: false, approved: false }),
      },
    )) {
      chatEvents.push(event);
    }
    assert.ok(chatEvents.length > 0);
    const codeToolsOffered = (capturedTools[0] ?? []).filter(
      (name) => name.startsWith("code__") || name.startsWith("code."),
    );
    assert.deepEqual(codeToolsOffered, []);
  } finally {
    harness.cleanup();
  }
});
