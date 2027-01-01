import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ScheduleCreateRequestV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import {
  createBoundedProviderAdapter,
  createLocalCliAdapter,
  type LocalCliChildProcess,
  type LocalCliDetectionV1,
} from "@teyrin/model-fabric";
import {
  ScheduledTasksEngineV1,
  ScheduledTasksRepositoryV1,
} from "@teyrin/scheduler";

import { DesktopSessionAuthority } from "../src/main/desktop-session.js";
import {
  FounderDesktopRuntime,
  CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR,
  SUBSCRIPTION_CLI_UNATTENDED_BLOCKED_ERROR,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";

const scope = {
  tenantId: "tenant_p8_h0",
  userId: "user_p8_h0",
  workspaceId: "workspace_p8_h0",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-01T07:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_p8_h0",
  expiresAt: "2099-12-01T07:00:00.000Z",
  processInstanceId: "process_p8_h0",
  scope,
  sessionId: "session_p8_h0",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

class MockCliProcess extends EventEmitter implements LocalCliChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 99002;
  stdinText = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinText +=
        typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
  }

  kill(): boolean {
    return true;
  }
}

function makeDetectedClis(): readonly LocalCliDetectionV1[] {
  return [
    {
      authStatus: "authenticated",
      command: "claude",
      displayName: "Claude (Claude Code CLI)",
      id: "claude-cli",
      installHint: "npm i -g @anthropic-ai/claude-code",
      installed: true,
      loginHint:
        "Run `claude` in a terminal to sign in with your Claude account.",
      version: "2.1.0",
    },
    {
      authStatus: "authenticated",
      command: "agy",
      displayName: "Google Antigravity (AI Pro / Ultra CLI)",
      id: "antigravity-cli",
      installHint: "Install Antigravity CLI",
      installed: true,
      loginHint: "Run `agy` in a terminal to sign in.",
      version: "1.4.0",
    },
  ];
}

function openAiTextResponse(model: string, text: string): Response {
  const chunks = [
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
  ];
  const body =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 12, prompt_tokens: 40, total_tokens: 52 },
    })}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("Stage H0 migrates legacy high-risk always-allow tools once and surfaces dismissible notice", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-h0-migration-"));
  const secureDir = join(directory, "secure");
  mkdirSync(secureDir, { recursive: true });
  const key = randomBytes(32);
  writeFileSync(
    join(secureDir, "founder-state-key.enc"),
    testEncryption.encryptString(key.toString("base64")),
  );
  const store = new LocalStateStore({
    databasePath: join(secureDir, "founder-state.sqlite"),
    keyProvider: { getProfileKey: () => ({ key, keyId: "founder-alpha-v1" }) },
    profileId: "founder-alpha",
  });
  const repo = new FounderStateRepository(store, scope);
  repo.saveAlwaysAllowedTools([
    "code.clone",
    "code.run",
    "code.process_start",
    "code.delete",
    "git.push",
    "github.merge_pull_request",
    "cloudflare.deploy_pages",
    "deploy.vercel",
    "gmail.create_draft",
  ]);
  store.close();

  const runtime = await FounderDesktopRuntime.create(
    directory,
    session,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );
  try {
    assert.deepEqual(runtime.getAlwaysAllowedTools(), [
      "code.clone",
      "gmail.create_draft",
    ]);
    const notice = runtime.getToolApprovalMigrationNotice();
    assert.ok(notice);
    assert.equal(notice.dismissed, false);
    assert.deepEqual(notice.removedTools, [
      "cloudflare.deploy_pages",
      "code.delete",
      "code.process_start",
      "code.run",
      "deploy.vercel",
      "git.push",
      "github.merge_pull_request",
    ]);

    assert.equal(runtime.dismissToolApprovalMigrationNotice(), null);
    assert.equal(runtime.getToolApprovalMigrationNotice(), null);

    // Stage H3: high-risk tools cannot be granted unscoped always-allow.
    assert.throws(
      () => runtime.allowAlwaysTool("code.network_run"),
      /high-risk action/u,
    );
    assert.throws(
      () => runtime.allowAlwaysTool("git.push"),
      /high-risk action/u,
    );

    // Explicitly allowing a non-high-risk tool after migration is NOT stripped on future calls.
    assert.ok(runtime.allowAlwaysTool("git.fetch").includes("git.fetch"));
  } finally {
    runtime.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Stage H0 subscription CLI guardrail blocks unattended scheduled runs by default and routes Auto to API/local while keeping interactive sessions enabled", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-h0-guardrail-"));
  const cliCalls: string[] = [];
  const apiCalls: string[] = [];

  const runtime = await FounderDesktopRuntime.create(
    directory,
    session,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              model?: string;
            };
            apiCalls.push(parsed.model ?? "unknown");
            return openAiTextResponse(
              parsed.model ?? "gpt-4o-mini",
              "Scheduled summary ok.",
            );
          },
          policy,
        }),
      createLocalCliAdapter: ({ policy, providerId }) =>
        createLocalCliAdapter({
          platform: "linux",
          policy,
          providerId,
          resolveCommand: async (command) => `/usr/local/bin/${command}`,
          spawnImplementation: () => {
            const child = new MockCliProcess();
            child.stdin.on("finish", () => {
              cliCalls.push(providerId);
              if (providerId === "claude-cli") {
                child.stdout.write(
                  `${JSON.stringify({
                    is_error: false,
                    result: "Interactive CLI answer ok.",
                    type: "result",
                    usage: { input_tokens: 20, output_tokens: 10 },
                  })}\n`,
                );
              } else {
                child.stdout.write(
                  `${JSON.stringify({
                    content: "Interactive CLI answer ok.",
                    delta: true,
                    role: "assistant",
                    type: "message",
                  })}\n`,
                );
                child.stdout.write(
                  `${JSON.stringify({
                    response: "Interactive CLI answer ok.",
                    stats: { input_tokens: 20, output_tokens: 10 },
                    type: "result",
                  })}\n`,
                );
              }
              child.stdout.end();
              queueMicrotask(() => child.emit("close", 0, null));
            });
            return child;
          },
        }),
      detectLocalClis: async () => makeDetectedClis(),
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    assert.deepEqual(runtime.getSubscriptionCliGuardrail(), {
      blockUnattended: true,
    });

    // 1. Interactive chat still works normally on subscription CLIs.
    let interactiveText = "";
    for await (const event of runtime.streamChat({
      conversationId: "conv_interactive_cli",
      prompt: "Say hello interactively",
      routeId: "antigravity-cli",
    })) {
      if (event.type === "chat.delta") interactiveText += event.content;
    }
    assert.match(interactiveText, /Interactive CLI answer ok/u);
    assert.equal(cliCalls.length, 1);

    // 2. With only subscription CLIs configured, unattended scheduled tasks fail with clear guardrail error.
    const schedStore = new LocalStateStore({
      databasePath: join(directory, "sched.sqlite"),
      keyProvider: {
        getProfileKey: () => ({
          key: randomBytes(32),
          keyId: "sched-key",
        }),
      },
      profileId: "scheduled-tasks-v1",
    });
    const repo = new ScheduledTasksRepositoryV1(schedStore, scope);
    const engine = new ScheduledTasksEngineV1({
      executionContext: () => ({ deviceId: session.deviceId, online: true }),
      executor: runtime.createScheduledTaskExecutor(),
      repository: repo,
      retryPolicy: {
        baseDelayMs: 5,
        maxRetries: 0,
        sleep: async () => {},
      },
    });
    const createReq: ScheduleCreateRequestV1 = {
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 120_000,
        maxRunsPerDay: 5,
      },
      cadence: { kind: "daily", localTime: "08:00" },
      idempotencyKey: "h0_protected_brief",
      missedRunPolicy: "coalesce",
      modelRouteId: "auto",
      name: "Protected brief",
      privacyCeiling: "public",
      prompt: "Give a quick status line.",
      requiresLocalDevice: false,
      sourceIds: [],
      taskCapability: "analyse",
      timeZone: "Europe/London",
    };
    const schedule = repo.create(createReq);
    // The app can say so before the first run instead of after it.
    assert.equal(await runtime.automationsBlockedBy(), "plan_not_allowed");
    const blockedRes = await engine.runScheduleNow(schedule.scheduleId);
    assert.equal(blockedRes.run.status, "failed");
    assert.equal(
      blockedRes.log.errorMessage,
      SUBSCRIPTION_CLI_UNATTENDED_BLOCKED_ERROR,
    );
    assert.equal(cliCalls.length, 1, "CLI must never be invoked unattended");

    // 3. Explicit CLI route on scheduled task also blocks.
    const cliSched = repo.create({
      ...createReq,
      idempotencyKey: "h0_explicit_cli_brief",
      modelRouteId: "claude-cli",
      name: "Explicit CLI brief",
    });
    const blockedExplicitRes = await engine.runScheduleNow(cliSched.scheduleId);
    assert.equal(blockedExplicitRes.run.status, "failed");
    assert.equal(
      blockedExplicitRes.log.errorMessage,
      CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR,
    );

    // 4. Once an API key provider is configured, scheduled Auto routes around subscription CLIs to the API provider.
    await runtime.configureProvider("openai", "sk-test-h0-api-key-1234567890");
    assert.equal(await runtime.automationsBlockedBy(), undefined);
    const apiRes = await engine.runScheduleNow(schedule.scheduleId);
    assert.equal(apiRes.run.status, "completed");
    assert.ok(apiCalls.length >= 1);
    assert.equal(cliCalls.length, 1);

    // 5. Turning off the guardrail allows other plans, explicitly opted in by the owner.
    assert.deepEqual(runtime.setSubscriptionCliGuardrail(false), {
      blockUnattended: false,
    });
    const planSched = repo.create({
      ...createReq,
      idempotencyKey: "h0_allowed_plan_brief",
      modelRouteId: "antigravity-cli",
      name: "Allowed plan brief",
    });
    const allowedCliRes = await engine.runScheduleNow(planSched.scheduleId);
    assert.equal(allowedCliRes.run.status, "completed");
    assert.equal(cliCalls.length, 2);

    // 6. A Claude plan stays out of automations whatever the owner allows.
    const claudeRes = await engine.runScheduleNow(cliSched.scheduleId);
    assert.equal(claudeRes.run.status, "failed");
    assert.equal(
      claudeRes.log.errorMessage,
      CLAUDE_PLAN_UNATTENDED_BLOCKED_ERROR,
    );
    assert.ok(!cliCalls.includes("claude-cli"));

    schedStore.close();
  } finally {
    runtime.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("FounderDesktopRuntime renews session via DesktopSessionAuthority across >10h uptime and fails closed on revoke", async () => {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-session-renew-"));
  const nowReal = Date.now();
  let currentMs = nowReal - 10 * 60 * 60 * 1_000;
  const authority = new DesktopSessionAuthority(
    "device_p8_h0",
    () => new Date(currentMs),
  );
  const initialSession = authority.issue(scope, 1);

  const runtime = await FounderDesktopRuntime.create(
    directory,
    initialSession,
    undefined,
    1,
    undefined,
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async () =>
            openAiTextResponse("gpt-4o-mini", "Renewed session reply ok."),
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: testEncryption,
      now: () => currentMs,
      resolveSession: () => authority.require("chat.stream"),
    },
  );
  runtime.setAutomaticMemoryPreference("off");

  try {
    await runtime.configureProvider("openai", "sk-test-session-key-1234567890");

    // Simulate 10 hours elapsing (2 hours past initial 8h expiry, so initialSession.expiresAt is already expired).
    currentMs += 10 * 60 * 60 * 1_000;

    const conversationId = runtime.reserveAttachmentConversation();
    const execution = runtime.prepareChatExecution({
      conversationId,
      prompt: "Still working after 24 hours?",
      routeId: "openai",
    });
    let reply = "";
    try {
      for await (const event of runtime.streamChat(
        {
          conversationId,
          prompt: "Still working after 24 hours?",
          routeId: "openai",
        },
        undefined,
        { execution },
      )) {
        if (event.type === "chat.delta") reply += event.content;
      }
    } finally {
      runtime.settleChatExecution(execution, "failed");
    }
    assert.match(reply, /Renewed session reply ok/u);

    // Revoking the session still fails closed immediately.
    authority.revoke();
    assert.throws(
      () =>
        runtime.prepareChatExecution({
          conversationId,
          prompt: "Should fail after revoke",
          routeId: "openai",
        }),
      /unavailable or expired/u,
    );
  } finally {
    runtime.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
