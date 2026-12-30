import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type ModelExecutionPolicyV2,
} from "@teyrin/contracts";
import type { FounderPrincipalStateStore } from "@teyrin/founder-state";
import {
  CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
  createBoundedProviderAdapter,
  type ListLocalClaudeCliMcpConnectorsOptionsV1,
} from "@teyrin/model-fabric";
import { ProjectCatalogueRepository } from "@teyrin/workspace-catalogue";

import {
  FounderDesktopRuntime,
  type FounderChatStreamEventV1,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  IncognitoSessionStore,
  PrivateVaultAuthError,
  PrivateVaultLockedError,
  PrivateVaultService,
  type PrivateVaultEncryptionAdapterV1,
} from "../src/main/private-vault.js";

const scope = {
  tenantId: "tenant_private_chats",
  userId: "user_private_chats",
  workspaceId: "workspace_private_chats",
} as const;

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-11-27T12:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_private_chats",
  expiresAt: "2099-11-27T12:00:00.000Z",
  processInstanceId: "process_private_chats",
  scope,
  sessionId: "session_private_chats",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption &
  PrivateVaultEncryptionAdapterV1 = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function openAiSseResponse(
  text: string,
  model = "deepseek-v4-flash",
): Response {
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
  const lines = [
    ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
    `data: ${JSON.stringify({
      choices: [],
      model,
      usage: { completion_tokens: 18, prompt_tokens: 64, total_tokens: 82 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

test("PrivateVaultService: scrypt PIN setup, unlock, lock, changePin, fail-closed, and zero plaintext PIN on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-vault-pin-"));
  try {
    const vault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
    });

    assert.deepEqual(vault.getStatus(), {
      autoLockMinutes: 15,
      configured: false,
      conversationCount: 0,
      failedAttempts: 0,
      lockedUntil: null,
      remainingLockoutMs: 0,
      unlocked: false,
    });
    assert.equal(vault.isUnlocked(), false);

    // Fail closed before setup.
    assert.throws(() => vault.listConversations(), PrivateVaultLockedError);
    assert.throws(
      () =>
        vault.saveConversation({
          id: "vault_blocked",
          messages: [{ content: "nope", role: "user" }],
        }),
      PrivateVaultLockedError,
    );

    // PIN validation (4-12 trimmed non-empty chars).
    assert.throws(() => vault.setupPin("123"), PrivateVaultAuthError);
    assert.throws(() => vault.setupPin("   "), PrivateVaultAuthError);
    assert.throws(() => vault.setupPin("1234567890123"), PrivateVaultAuthError);
    assert.throws(() => vault.setupPin("12\n34"), PrivateVaultAuthError);

    // Valid PIN setup configures and unlocks immediately.
    const setupStatus = vault.setupPin("24680");
    assert.equal(setupStatus.configured, true);
    assert.equal(setupStatus.unlocked, true);
    assert.equal(vault.isUnlocked(), true);

    // Cannot call setupPin twice.
    assert.throws(() => vault.setupPin("9999"), PrivateVaultAuthError);

    // Save a conversation while unlocked.
    const saved = vault.saveConversation({
      id: "vault_alpha",
      messages: [
        { content: "Private financial plan 2027", role: "user" },
        { content: "Here is your private breakdown.", role: "assistant" },
      ],
    });
    assert.equal(saved.id, "vault_alpha");
    assert.equal(saved.title, "Private financial plan 2027");
    assert.equal(vault.listConversations().length, 1);

    // Raw disk files must NEVER contain the plaintext PIN or plaintext chat content.
    const dbBytes = readFileSync(join(dir, "secure", "private-vault.sqlite"));
    const keyBytes = readFileSync(join(dir, "secure", "private-vault-key.enc"));
    assert.equal(dbBytes.includes(Buffer.from("24680", "utf8")), false);
    assert.equal(keyBytes.includes(Buffer.from("24680", "utf8")), false);
    assert.equal(
      dbBytes.includes(Buffer.from("Private financial plan 2027", "utf8")),
      false,
    );

    // Lock fails closed on every read/write/config method.
    const lockedStatus = vault.lock();
    assert.equal(lockedStatus.unlocked, false);
    assert.equal(lockedStatus.conversationCount, 0);
    assert.throws(() => vault.listConversations(), PrivateVaultLockedError);
    assert.throws(
      () => vault.getConversation("vault_alpha"),
      PrivateVaultLockedError,
    );
    assert.throws(
      () => vault.renameConversation("vault_alpha", "Renamed"),
      PrivateVaultLockedError,
    );
    assert.throws(
      () => vault.deleteConversation("vault_alpha"),
      PrivateVaultLockedError,
    );
    assert.throws(() => vault.setAutoLockMinutes(5), PrivateVaultLockedError);

    // Wrong PIN fails; correct PIN unlocks.
    assert.throws(() => vault.unlock("99999"), PrivateVaultAuthError);
    assert.equal(vault.isUnlocked(), false);
    const unlocked = vault.unlock("24680");
    assert.equal(unlocked.unlocked, true);
    assert.equal(unlocked.conversationCount, 1);

    // Change PIN rotates salt & hash.
    assert.throws(
      () => vault.changePin("wrong", "778899"),
      PrivateVaultAuthError,
    );
    vault.changePin("24680", "778899");
    vault.lock();
    assert.throws(() => vault.unlock("24680"), PrivateVaultAuthError);
    assert.equal(vault.unlock("778899").unlocked, true);

    // Rename & delete work while unlocked.
    const renamed = vault.renameConversation("vault_alpha", "Tax Notes");
    assert.equal(renamed.title, "Tax Notes");
    assert.equal(vault.getConversation("vault_alpha")?.title, "Tax Notes");
    assert.equal(vault.deleteConversation("vault_alpha"), true);
    assert.equal(vault.getConversation("vault_alpha"), undefined);
    assert.equal(vault.listConversations().length, 0);

    vault.close();
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("PrivateVaultService: progressive brute-force lockout (30s, 2m, 5m), idle auto-lock, restart persistence, and RESET VAULT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-vault-security-"));
  let currentMs = Date.parse("2026-11-27T10:00:00.000Z");
  const now = () => currentMs;

  try {
    let vault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
      now,
    });
    vault.setupPin("4321", 5);
    vault.saveConversation({
      id: "vault_persist_1",
      messages: [{ content: "Encrypted across restarts", role: "user" }],
    });

    // Activity touch extends 5-minute idle timer.
    currentMs += 4 * 60_000;
    assert.equal(vault.isUnlocked(), true);
    vault.touchActivity();
    currentMs += 4 * 60_000;
    assert.equal(vault.isUnlocked(), true);

    // 5 full minutes of inactivity auto-locks the vault.
    currentMs += 5 * 60_000;
    assert.equal(vault.isUnlocked(), false);
    assert.throws(() => vault.listConversations(), PrivateVaultLockedError);

    // Manual auto-lock (0) never auto-locks on idle.
    vault.unlock("4321");
    vault.setAutoLockMinutes(0);
    currentMs += 120 * 60_000;
    assert.equal(vault.isUnlocked(), true);
    assert.throws(() => vault.setAutoLockMinutes(10 as 5), TypeError);
    vault.lock();

    // 4 wrong attempts: no lockout yet.
    for (let i = 1; i <= 4; i += 1) {
      assert.throws(
        () => vault.unlock("0000"),
        (error: unknown) => {
          assert.ok(error instanceof PrivateVaultAuthError);
          assert.equal(error.code, "invalid_pin");
          assert.equal(error.failedAttempts, i);
          assert.equal(error.remainingLockoutMs, 0);
          return true;
        },
      );
    }

    // 5th wrong attempt triggers 30s lockout.
    assert.throws(
      () => vault.unlock("0000"),
      (error: unknown) => {
        assert.ok(error instanceof PrivateVaultAuthError);
        assert.equal(error.code, "locked_out");
        assert.equal(error.failedAttempts, 5);
        assert.equal(error.remainingLockoutMs, 30_000);
        return true;
      },
    );

    // Even the correct PIN is blocked during lockout, including across restart!
    assert.throws(
      () => vault.unlock("4321"),
      (error: unknown) =>
        error instanceof PrivateVaultAuthError && error.code === "locked_out",
    );
    vault.close();

    vault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
      now,
    });
    assert.equal(vault.getStatus().remainingLockoutMs, 30_000);
    assert.throws(
      () => vault.unlock("4321"),
      (error: unknown) =>
        error instanceof PrivateVaultAuthError && error.code === "locked_out",
    );

    // After 30s, wrong attempt #6 triggers 2m lockout.
    currentMs += 30_000;
    assert.throws(
      () => vault.unlock("0000"),
      (error: unknown) => {
        assert.ok(error instanceof PrivateVaultAuthError);
        assert.equal(error.code, "locked_out");
        assert.equal(error.failedAttempts, 6);
        assert.equal(error.remainingLockoutMs, 120_000);
        return true;
      },
    );

    // After 2m, wrong attempt #7 triggers 5m lockout.
    currentMs += 120_000;
    assert.throws(
      () => vault.unlock("0000"),
      (error: unknown) => {
        assert.ok(error instanceof PrivateVaultAuthError);
        assert.equal(error.code, "locked_out");
        assert.equal(error.failedAttempts, 7);
        assert.equal(error.remainingLockoutMs, 300_000);
        return true;
      },
    );

    // After 5m, correct PIN unlocks, clears lockout counters, and restores encrypted conversation.
    currentMs += 300_000;
    const restoredStatus = vault.unlock("4321");
    assert.equal(restoredStatus.unlocked, true);
    assert.equal(restoredStatus.failedAttempts, 0);
    assert.equal(restoredStatus.remainingLockoutMs, 0);
    const loaded = vault.getConversation("vault_persist_1");
    assert.equal(loaded?.messages[0]?.content, "Encrypted across restarts");

    // Lock and test resetVault confirmation requirement ("RESET VAULT" exact).
    vault.lock();
    assert.throws(() => vault.resetVault("reset vault"), PrivateVaultAuthError);
    const resetStatus = vault.resetVault("RESET VAULT");
    assert.equal(resetStatus.configured, false);
    assert.equal(resetStatus.unlocked, false);
    assert.equal(resetStatus.failedAttempts, 0);

    // Re-setup after reset starts completely clean with 0 old chats.
    vault.setupPin("9090");
    assert.equal(vault.listConversations().length, 0);
    assert.equal(vault.getConversation("vault_persist_1"), undefined);

    vault.close();
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("IncognitoSessionStore keeps sessions strictly in RAM and wipes cleanly", () => {
  const store = new IncognitoSessionStore();
  assert.deepEqual(store.listIds(), []);
  assert.equal(store.get("incog_1"), undefined);

  store.appendTurn("incog_1", { content: "hello", role: "user" });
  store.appendTurn("incog_1", { content: "hi there", role: "assistant" });
  assert.deepEqual(store.listIds(), ["incog_1"]);
  assert.equal(store.get("incog_1")?.turns.length, 2);

  assert.equal(store.clear("incog_1"), true);
  assert.equal(store.get("incog_1"), undefined);
  assert.deepEqual(store.listIds(), []);

  store.appendTurn("incog_a", { content: "one", role: "user" });
  store.appendTurn("incog_b", { content: "two", role: "user" });
  assert.equal(store.clearAll(), 2);
  assert.deepEqual(store.listIds(), []);
});

test("FounderDesktopRuntime: Incognito mode keeps turns in RAM only, blocks memory/recall/sidebar leakage, and honors incognitoLocalOnly restricted classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-incog-e2e-"));
  const capturedCloudBodies: Record<string, unknown>[] = [];
  const capturedOllamaBodies: Record<string, unknown>[] = [];
  let ollamaAvailable = false;
  const currentMs = Date.parse("2026-11-27T14:00:00.000Z");

  const createAdapter = ({
    policy,
  }: {
    readonly policy: ModelExecutionPolicyV2;
  }) =>
    createBoundedProviderAdapter({
      fetchImplementation: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (
          url.includes("127.0.0.1:11434") ||
          url.includes("localhost:11434")
        ) {
          capturedOllamaBodies.push(body);
          return openAiSseResponse(
            "Local Ollama private answer.",
            "llama3.2:latest",
          );
        }
        capturedCloudBodies.push(body);
        const turnCount = capturedCloudBodies.length;
        return openAiSseResponse(
          turnCount === 1
            ? "Acknowledged codename ORION_INCOG_42."
            : "Your codename from turn 1 is ORION_INCOG_42.",
        );
      },
      policy,
    });

  let runtimeToClose: FounderDesktopRuntime | undefined;
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () =>
          ollamaAvailable
            ? [
                {
                  digest: "sha256:testollama",
                  modifiedAt: "2026-11-27T00:00:00.000Z",
                  name: "llama3.2:latest",
                  sizeBytes: 2_000_000_000,
                },
              ]
            : [],
        encryption: testEncryption,
        now: () => currentMs,
      },
    );
    runtimeToClose = runtime;
    await runtime.configureDeepSeek(
      ["sk", "test", "deepseek", "incog", "1234567890"].join("-"),
    );

    // Seed a saved memory fact to verify ZERO memory injection into incognito chats.
    runtime.remember({
      category: "preference",
      pinned: true,
      text: "My favorite color is CERULEAN_MEM_99.",
    });

    // Turn 1: Incognito chat (standard cloud-eligible incognito).
    const exec1 = runtime.prepareChatExecution({
      privacyMode: "incognito",
      prompt: "Remember my secret codename is ORION_INCOG_42.",
      routeId: "deepseek",
    });
    assert.match(exec1.conversationId, /^incog_/);

    // A first message that stops early must not lock the person out of the chat.
    runtime.assertConversationContinuation(exec1.conversationId);
    assert.throws(
      () => runtime.assertConversationContinuation("incog_never_started"),
      /unavailable/u,
    );

    // Ephemeral checkpoint must succeed without touching founder-state.
    assert.equal(
      runtime.checkpointChatExecution(exec1, {
        eventDigest: "a".repeat(64),
        partialText: "Ack",
        previousEventDigest: "0".repeat(64),
        sequence: 1,
      }),
      true,
    );

    const events1: FounderChatStreamEventV1[] = [];
    for await (const event of runtime.streamChat(
      {
        conversationId: exec1.conversationId,
        privacyMode: "incognito",
        prompt: "Remember my secret codename is ORION_INCOG_42.",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec1 },
    )) {
      events1.push(event);
    }
    assert.ok(events1.some((e) => e.type === "chat.completed"));
    assert.equal(
      events1.some(
        (e) => e.type === "chat.memory_used" || e.type === "chat.memory_saved",
      ),
      false,
    );

    // Verify Turn 1 request to provider had ZERO memory context and ZERO memory tools.
    const body1Json = JSON.stringify(capturedCloudBodies[0] ?? {});
    assert.equal(body1Json.includes("CERULEAN_MEM_99"), false);
    assert.equal(body1Json.includes("memory_save"), false);
    assert.equal(body1Json.includes("memory_search"), false);
    assert.equal(body1Json.includes("memory_forget"), false);

    // Turn 2: Multi-turn RAM continuity on the same incognito session.
    runtime.assertConversationContinuation(exec1.conversationId);
    const exec2 = runtime.prepareChatExecution({
      conversationId: exec1.conversationId,
      privacyMode: "incognito",
      prompt: "What codename did I just give you?",
      routeId: "deepseek",
    });
    for await (const event of runtime.streamChat(
      {
        conversationId: exec1.conversationId,
        privacyMode: "incognito",
        prompt: "What codename did I just give you?",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec2 },
    )) {
      assert.ok(event.type);
    }
    const body2Json = JSON.stringify(capturedCloudBodies[1] ?? {});
    assert.equal(
      body2Json.includes("ORION_INCOG_42"),
      true,
      "Turn 2 must include Turn 1 from RAM IncognitoSessionStore",
    );
    assert.equal(body2Json.includes("CERULEAN_MEM_99"), false);

    // Zero leakage to sidebar conversations, MemoryEngine, or founder-state.sqlite!
    assert.equal(runtime.getConversations().length, 0);
    assert.equal(
      runtime
        .getMemoryState()
        .items.some((item) => item.text.includes("ORION_INCOG_42")),
      false,
    );
    const founderDbBytes = readFileSync(
      join(dir, "secure", "founder-state.sqlite"),
    );
    assert.equal(
      founderDbBytes.includes(Buffer.from("ORION_INCOG_42", "utf8")),
      false,
    );

    // Clear incognito wipes RAM completely.
    assert.equal(
      runtime.getIncognitoConversation(exec1.conversationId)?.turns.length,
      4,
    );
    assert.equal(
      runtime.clearIncognitoConversation(exec1.conversationId),
      true,
    );
    assert.equal(
      runtime.getIncognitoConversation(exec1.conversationId),
      undefined,
    );
    assert.throws(
      () => runtime.assertConversationContinuation(exec1.conversationId),
      TypeError,
    );

    // incognitoLocalOnly: true raises classification to "restricted" (F01) -> blocks cloud!
    const preflightLocalOnly = await runtime.preflightChat({
      incognitoLocalOnly: true,
      privacyMode: "incognito",
      prompt: "Keep this strictly on my PC.",
      routeId: "auto",
    });
    assert.equal(preflightLocalOnly.classification, "restricted");
    assert.equal(preflightLocalOnly.activeMemoriesCount, 0);
    assert.ok(
      preflightLocalOnly.warnings.some((w) =>
        w.toLowerCase().includes("local"),
      ),
    );

    const cloudCallsBefore = capturedCloudBodies.length;
    await assert.rejects(async () => {
      for await (const event of runtime.streamChat({
        incognitoLocalOnly: true,
        privacyMode: "incognito",
        prompt: "Keep this strictly on my PC.",
        routeId: "deepseek",
      })) {
        assert.fail(`Unexpected cloud event: ${event.type}`);
      }
    });
    assert.equal(
      capturedCloudBodies.length,
      cloudCallsBefore,
      "incognitoLocalOnly must make ZERO cloud calls",
    );

    // Enable local Ollama on a fresh runtime (with both DeepSeek + Ollama configured) ->
    // incognitoLocalOnly routes strictly to local Ollama with ZERO cloud calls!
    runtime.close();
    runtimeToClose = undefined;

    ollamaAvailable = true;
    const localRuntime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [
          {
            digest: "sha256:testollama",
            modifiedAt: "2026-11-27T00:00:00.000Z",
            name: "llama3.2:latest",
            sizeBytes: 2_000_000_000,
          },
        ],
        encryption: testEncryption,
        now: () => currentMs,
      },
    );
    runtimeToClose = localRuntime;

    const localExec = localRuntime.prepareChatExecution({
      incognitoLocalOnly: true,
      privacyMode: "incognito",
      prompt: "Local-only incognito check.",
      routeId: "auto",
    });
    assert.equal(localExec.inputClassification, "restricted");
    for await (const event of localRuntime.streamChat(
      {
        conversationId: localExec.conversationId,
        incognitoLocalOnly: true,
        privacyMode: "incognito",
        prompt: "Local-only incognito check.",
        routeId: "auto",
      },
      undefined,
      { execution: localExec },
    )) {
      assert.ok(event.type);
    }
    assert.equal(capturedCloudBodies.length, cloudCallsBefore);
    assert.equal(capturedOllamaBodies.length, 1);

    // Closing runtime wipes all remaining incognito sessions from RAM.
    assert.equal(localRuntime.listIncognitoConversationIds().length, 1);
    localRuntime.close();
    runtimeToClose = undefined;
    assert.equal(localRuntime.listIncognitoConversationIds().length, 0);
  } finally {
    try {
      runtimeToClose?.close();
    } catch {
      // already closed
    }
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("FounderDesktopRuntime: PIN-Locked Private Vault chats fail closed while locked, persist encrypted only in private-vault.sqlite, and never leak to sidebar or memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-vault-e2e-"));
  const capturedBodies: Record<string, unknown>[] = [];

  const createAdapter = ({
    policy,
  }: {
    readonly policy: ModelExecutionPolicyV2;
  }) =>
    createBoundedProviderAdapter({
      fetchImplementation: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        capturedBodies.push(body);
        return openAiSseResponse(
          capturedBodies.length === 1
            ? "Stored safely in your vault discussion."
            : "Yes, your vault secret was TITAN_VAULT_77.",
        );
      },
      policy,
    });

  try {
    const vault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
    });
    vault.setupPin("654321");
    vault.lock();

    const runtime = await FounderDesktopRuntime.create(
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
    runtime.attachPrivateVault(vault);
    await runtime.configureDeepSeek(
      ["sk", "test", "deepseek", "vault", "1234567890"].join("-"),
    );

    // Seed a saved memory to confirm ZERO memory leakage into Vault chats.
    runtime.remember({
      category: "fact",
      pinned: true,
      text: "My standard workspace fact is EMERALD_STD_11.",
    });

    // While locked: preflightChat, prepareChatExecution, and streamChat ALL fail closed!
    await assert.rejects(
      () =>
        runtime.preflightChat({
          privacyMode: "vault",
          prompt: "Locked attempt",
        }),
      PrivateVaultLockedError,
    );
    assert.throws(
      () =>
        runtime.prepareChatExecution({
          privacyMode: "vault",
          prompt: "Locked attempt",
          routeId: "deepseek",
        }),
      PrivateVaultLockedError,
    );
    await assert.rejects(async () => {
      for await (const event of runtime.streamChat({
        privacyMode: "vault",
        prompt: "Locked attempt",
        routeId: "deepseek",
      })) {
        assert.fail(`Unexpected locked vault event: ${event.type}`);
      }
    }, PrivateVaultLockedError);

    // Unlock vault and run multi-turn encrypted vault chat.
    vault.unlock("654321");
    const preflight = await runtime.preflightChat({
      privacyMode: "vault",
      prompt: "Remember my vault secret is TITAN_VAULT_77.",
      routeId: "deepseek",
    });
    assert.equal(preflight.activeMemoriesCount, 0);

    const exec1 = runtime.prepareChatExecution({
      privacyMode: "vault",
      prompt: "Remember my vault secret is TITAN_VAULT_77.",
      routeId: "deepseek",
    });
    assert.match(exec1.conversationId, /^vault_/);

    for await (const event of runtime.streamChat(
      {
        conversationId: exec1.conversationId,
        privacyMode: "vault",
        prompt: "Remember my vault secret is TITAN_VAULT_77.",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec1 },
    )) {
      assert.ok(event.type);
    }

    // Turn 2 on the same vault conversation restores Turn 1 from PrivateVaultService.
    runtime.assertConversationContinuation(exec1.conversationId);
    const exec2 = runtime.prepareChatExecution({
      conversationId: exec1.conversationId,
      privacyMode: "vault",
      prompt: "Repeat my vault secret.",
      routeId: "deepseek",
    });
    for await (const event of runtime.streamChat(
      {
        conversationId: exec1.conversationId,
        privacyMode: "vault",
        prompt: "Repeat my vault secret.",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec2 },
    )) {
      assert.ok(event.type);
    }

    // Verify ZERO memory injection / memory tools and intact Turn 1 context in Turn 2.
    assert.equal(
      JSON.stringify(capturedBodies[0]).includes("EMERALD_STD_11"),
      false,
    );
    assert.equal(
      JSON.stringify(capturedBodies[0]).includes("memory_save"),
      false,
    );
    assert.equal(
      JSON.stringify(capturedBodies[1]).includes("TITAN_VAULT_77"),
      true,
    );

    // Verify strict isolation: ZERO presence in standard sidebar, MemoryEngine, or founder-state.sqlite!
    assert.equal(runtime.getConversations().length, 0);
    assert.equal(
      runtime
        .getMemoryState()
        .items.some((item) => item.text.includes("TITAN_VAULT_77")),
      false,
    );
    const founderDbBytes = readFileSync(
      join(dir, "secure", "founder-state.sqlite"),
    );
    assert.equal(
      founderDbBytes.includes(Buffer.from("TITAN_VAULT_77", "utf8")),
      false,
    );

    // Verify encrypted at rest in private-vault.sqlite (zero plaintext on disk).
    const vaultDbBytes = readFileSync(
      join(dir, "secure", "private-vault.sqlite"),
    );
    assert.equal(
      vaultDbBytes.includes(Buffer.from("TITAN_VAULT_77", "utf8")),
      false,
    );

    // Verify persistence across full restart of both PrivateVaultService and FounderDesktopRuntime.
    runtime.close();
    vault.close();

    const restartedVault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
    });
    assert.equal(restartedVault.isUnlocked(), false);
    assert.throws(
      () => restartedVault.getConversation(exec1.conversationId),
      PrivateVaultLockedError,
    );

    restartedVault.unlock("654321");
    const restoredConv = restartedVault.getConversation(exec1.conversationId);
    assert.ok(restoredConv);
    assert.equal(restoredConv.messages.length, 4);
    assert.equal(
      restoredConv.messages[0]?.content,
      "Remember my vault secret is TITAN_VAULT_77.",
    );

    const restartedRuntime = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        privateVault: restartedVault,
      },
    );
    assert.equal(restartedRuntime.getConversations().length, 0);
    assert.equal(restartedRuntime.getPrivateVault(), restartedVault);

    restartedRuntime.close();
    restartedVault.close();
  } finally {
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

function createMemoryPrincipalState(): FounderPrincipalStateStore {
  const store = new Map<string, unknown>();
  return {
    load<T>(resource: string): T | undefined {
      return store.get(resource) as T | undefined;
    },
    loadResult<T>(resource: string) {
      if (!store.has(resource)) return { status: "absent" as const };
      return {
        status: "present" as const,
        value: store.get(resource) as T,
      };
    },
    save<T>(resource: string, payload: T): void {
      store.set(resource, structuredClone(payload));
    },
  };
}

test("moveConversationToProject: moves chat into project, updates project filtering, moves back to General (null), rejects invalid/vault/archived IDs, and survives full restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-move-project-"));
  const principalState = createMemoryPrincipalState();
  const projectRepo = new ProjectCatalogueRepository(
    principalState,
    scope.workspaceId,
  );
  const createdAlpha = projectRepo.create({
    expectedRevision: 1,
    idempotencyKey: "create_alpha",
    name: "Project Alpha",
  });
  const createdArchived = projectRepo.create({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "create_archived",
    name: "Project Archived",
  });
  projectRepo.selectRoot({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "select_root_before_archive",
  });
  projectRepo.archive({
    expectedRevision: projectRepo.getCatalogue().revision,
    idempotencyKey: "archive_proj",
    projectId: createdArchived.project.id,
  });

  const projectAlphaId = createdAlpha.project.id;
  const archivedProjectId = createdArchived.project.id;

  const createAdapter = ({
    policy,
  }: {
    readonly policy: ModelExecutionPolicyV2;
  }) =>
    createBoundedProviderAdapter({
      fetchImplementation: async () =>
        openAiSseResponse("Here is the roadmap summary for Alpha."),
      policy,
    });

  let activeRuntime: FounderDesktopRuntime | undefined;
  try {
    const generalRuntime = await FounderDesktopRuntime.create(
      dir,
      session,
      principalState,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    activeRuntime = generalRuntime;
    await generalRuntime.configureDeepSeek(
      ["sk", "test", "deepseek", "moveproj", "1234567890"].join("-"),
    );

    const convId = "conversation_move_proj_1";
    const exec = generalRuntime.prepareChatExecution({
      conversationId: convId,
      prompt: "Draft our Q3 launch checklist.",
      routeId: "deepseek",
    });
    for await (const event of generalRuntime.streamChat(
      {
        conversationId: convId,
        prompt: "Draft our Q3 launch checklist.",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec },
    )) {
      assert.ok(event.type);
    }

    generalRuntime.renameConversation(convId, "Launch Checklist");
    generalRuntime.setConversationPinned(convId, true);
    const beforeMove = await generalRuntime.getConversation(convId);
    assert.equal(beforeMove.title, "Launch Checklist");
    assert.equal(beforeMove.pinned, true);
    assert.equal(beforeMove.messages.length, 2);
    assert.equal(beforeMove.runs.length, 1);

    // Reject private vault / incognito IDs so private chats can never leak out.
    assert.throws(
      () =>
        generalRuntime.moveConversationToProject(
          "vault_secret_1",
          projectAlphaId,
        ),
      /Private Vault/i,
    );
    assert.throws(
      () =>
        generalRuntime.moveConversationToProject(
          "incog_temp_1",
          projectAlphaId,
        ),
      /Incognito/i,
    );

    // Reject nonexistent or archived target project IDs.
    assert.throws(
      () =>
        generalRuntime.moveConversationToProject(
          convId,
          "project_nonexistent_999",
        ),
      /not found/i,
    );
    assert.throws(
      () => generalRuntime.moveConversationToProject(convId, archivedProjectId),
      /archived/i,
    );
    assert.equal(generalRuntime.getConversations().length, 1);

    // Move chat from General into Project Alpha.
    const movedIntoProject = generalRuntime.moveConversationToProject(
      convId,
      projectAlphaId,
    );
    assert.deepEqual(movedIntoProject, {
      conversationId: convId,
      projectId: projectAlphaId,
    });
    assert.equal(generalRuntime.getConversations().length, 0);

    // Full restart into Project Alpha runtime confirms persistence + metadata preservation + continuation.
    generalRuntime.close();
    activeRuntime = undefined;

    const projectRuntime = await FounderDesktopRuntime.create(
      dir,
      session,
      principalState,
      1,
      projectAlphaId,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    activeRuntime = projectRuntime;
    const projectConversations = projectRuntime.getConversations();
    assert.equal(projectConversations.length, 1);
    const restoredInProject = projectConversations[0]!;
    assert.equal(restoredInProject.id, convId);
    assert.equal(restoredInProject.title, "Launch Checklist");
    assert.equal(restoredInProject.pinned, true);
    assert.equal(restoredInProject.updatedAt, beforeMove.updatedAt);
    assert.equal(restoredInProject.messages.length, 2);
    assert.equal(
      restoredInProject.messages[0]?.content,
      "Draft our Q3 launch checklist.",
    );
    assert.equal(
      restoredInProject.messages[1]?.content,
      "Here is the roadmap summary for Alpha.",
    );
    assert.equal(restoredInProject.runs.length, 1);
    assert.equal(restoredInProject.runs[0]?.runId, beforeMove.runs[0]?.runId);
    // Continuation origin check passes in target project.
    projectRuntime.assertConversationContinuation(convId);

    // Move chat back to General (null) and verify across another full restart.
    const movedBackToGeneral = projectRuntime.moveConversationToProject(
      convId,
      null,
    );
    assert.deepEqual(movedBackToGeneral, {
      conversationId: convId,
      projectId: null,
    });
    assert.equal(projectRuntime.getConversations().length, 0);

    projectRuntime.close();
    activeRuntime = undefined;

    const restartedGeneral = await FounderDesktopRuntime.create(
      dir,
      session,
      principalState,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    activeRuntime = restartedGeneral;
    const generalConversations = restartedGeneral.getConversations();
    assert.equal(generalConversations.length, 1);
    assert.equal(generalConversations[0]?.id, convId);
    assert.equal(generalConversations[0]?.title, "Launch Checklist");
    assert.equal(generalConversations[0]?.pinned, true);
    assert.equal(generalConversations[0]?.messages.length, 2);
    restartedGeneral.assertConversationContinuation(convId);

    restartedGeneral.close();
    activeRuntime = undefined;
  } finally {
    try {
      activeRuntime?.close();
    } catch {
      // already closed
    }
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("moveConversationToPrivateVault: fails closed when locked/unconfigured, moves crash-safely when unlocked, purges recall/vectors, and survives full restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-move-private-"));
  const capturedBodies: Record<string, unknown>[] = [];
  const principalState = createMemoryPrincipalState();

  const createAdapter = ({
    policy,
  }: {
    readonly policy: ModelExecutionPolicyV2;
  }) =>
    createBoundedProviderAdapter({
      fetchImplementation: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        capturedBodies.push(body);
        return openAiSseResponse(
          capturedBodies.length === 1
            ? "Noted your secret code COBALT_PRIVATE_LEDGER_8842."
            : "Checking what I remember about your ledger.",
        );
      },
      policy,
    });

  let activeRuntime: FounderDesktopRuntime | undefined;
  let activeVault: PrivateVaultService | undefined;
  try {
    const vault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
    });
    activeVault = vault;

    const runtime = await FounderDesktopRuntime.create(
      dir,
      session,
      principalState,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        privateVault: vault,
      },
    );
    activeRuntime = runtime;
    await runtime.configureDeepSeek(
      ["sk", "test", "deepseek", "movepriv", "1234567890"].join("-"),
    );
    runtime.setCrossProjectRecall(true);

    const regularConvId = "conversation_move_to_vault_1";
    const exec = runtime.prepareChatExecution({
      conversationId: regularConvId,
      prompt: "Please track COBALT_PRIVATE_LEDGER_8842 for my private taxes.",
      routeId: "deepseek",
    });
    for await (const event of runtime.streamChat(
      {
        conversationId: regularConvId,
        prompt: "Please track COBALT_PRIVATE_LEDGER_8842 for my private taxes.",
        routeId: "deepseek",
      },
      undefined,
      { execution: exec },
    )) {
      assert.ok(event.type);
    }
    runtime.renameConversation(regularConvId, "Private Tax Ledger");
    assert.deepEqual(
      runtime
        .getConversationSummaries()
        .map(({ id, title, projectId, messages, runs }) => ({
          id,
          title,
          projectId,
          messages,
          runs,
        })),
      [
        {
          id: regularConvId,
          title: "Private Tax Ledger",
          projectId: null,
          messages: [],
          runs: [],
        },
      ],
    );
    assert.ok(
      (await runtime.getConversation(regularConvId)).messages.length > 0,
    );

    // Confirm regular chat is currently in recall index & vector cache.
    const recallCheckBeforeConvId = "conversation_recall_probe_before";
    const beforeProbeExec = runtime.prepareChatExecution({
      conversationId: recallCheckBeforeConvId,
      prompt: "What did I say about COBALT_PRIVATE_LEDGER_8842 taxes?",
      routeId: "deepseek",
    });
    for await (const event of runtime.streamChat(
      {
        conversationId: recallCheckBeforeConvId,
        prompt: "What did I say about COBALT_PRIVATE_LEDGER_8842 taxes?",
        routeId: "deepseek",
      },
      undefined,
      { execution: beforeProbeExec },
    )) {
      assert.ok(event.type);
    }
    const beforeRecallBody = JSON.stringify(capturedBodies.at(-1) ?? {});
    assert.equal(
      beforeRecallBody.includes(
        "Noted your secret code COBALT_PRIVATE_LEDGER_8842.",
      ),
      true,
      "Prior regular chat turn should be recalled before moving to Private Vault",
    );
    // Clean up probe chat so only the target regular chat remains for the after-move check.
    runtime.deleteConversation(recallCheckBeforeConvId);

    // 1. Fail-closed when vault is unconfigured (original regular chat untouched).
    assert.throws(
      () => runtime.moveConversationToPrivateVault(regularConvId),
      (error: unknown) =>
        error instanceof PrivateVaultLockedError &&
        error.message ===
          "Unlock your Private Vault first before moving a chat into it.",
    );
    assert.equal(runtime.getConversations().length, 1);

    // 2. Setup PIN and lock vault -> still fails closed (original regular chat untouched).
    vault.setupPin("556677");
    vault.lock();
    assert.throws(
      () => runtime.moveConversationToPrivateVault(regularConvId),
      (error: unknown) =>
        error instanceof PrivateVaultLockedError &&
        error.message ===
          "Unlock your Private Vault first before moving a chat into it.",
    );
    assert.equal(runtime.getConversations().length, 1);

    // 3. Unlock vault and move regular chat into Private Vault.
    vault.unlock("556677");
    const moved = runtime.moveConversationToPrivateVault(regularConvId);
    assert.equal(moved.removedConversationId, regularConvId);
    assert.match(moved.vaultConversationId, /^vault_/);

    // Refuses moving an already-in-vault conversation ID.
    assert.throws(
      () => runtime.moveConversationToPrivateVault(moved.vaultConversationId),
      /already in your Private Vault/i,
    );

    // Original regular chat is deleted from regular storage.
    assert.equal(runtime.getConversations().length, 0);
    await assert.rejects(() => runtime.getConversation(regularConvId));

    // Moved chat is in Private Vault with all messages + title and zero plaintext on disk.
    const inVault = vault.getConversation(moved.vaultConversationId);
    assert.ok(inVault);
    assert.equal(inVault.title, "Private Tax Ledger");
    assert.equal(inVault.messages.length, 2);
    assert.equal(
      inVault.messages[0]?.content,
      "Please track COBALT_PRIVATE_LEDGER_8842 for my private taxes.",
    );
    assert.equal(
      inVault.messages[1]?.content,
      "Noted your secret code COBALT_PRIVATE_LEDGER_8842.",
    );
    const vaultDbBytes = readFileSync(
      join(dir, "secure", "private-vault.sqlite"),
    );
    assert.equal(
      vaultDbBytes.includes(Buffer.from("COBALT_PRIVATE_LEDGER_8842", "utf8")),
      false,
    );

    // Semantic recall / cross-project recall MUST NOT surface moved private turns!
    const recallCheckAfterConvId = "conversation_recall_probe_after";
    const afterProbeExec = runtime.prepareChatExecution({
      conversationId: recallCheckAfterConvId,
      prompt: "What did I say about COBALT_PRIVATE_LEDGER_8842 taxes?",
      routeId: "deepseek",
    });
    for await (const event of runtime.streamChat(
      {
        conversationId: recallCheckAfterConvId,
        prompt: "What did I say about COBALT_PRIVATE_LEDGER_8842 taxes?",
        routeId: "deepseek",
      },
      undefined,
      { execution: afterProbeExec },
    )) {
      assert.ok(event.type);
    }
    const afterRecallBody = JSON.stringify(capturedBodies.at(-1) ?? {});
    assert.equal(
      afterRecallBody.includes(
        "Noted your secret code COBALT_PRIVATE_LEDGER_8842.",
      ),
      false,
      "Moved private turns must never be surfaced by regular semantic recall",
    );

    // Full restart: locked vault denies access; unlocking restores moved chat; regular storage stays clean.
    runtime.close();
    activeRuntime = undefined;
    vault.close();
    activeVault = undefined;

    const restartedVault = await PrivateVaultService.create(dir, scope, {
      encryption: testEncryption,
    });
    activeVault = restartedVault;
    assert.equal(restartedVault.isUnlocked(), false);
    assert.throws(
      () => restartedVault.getConversation(moved.vaultConversationId),
      PrivateVaultLockedError,
    );
    restartedVault.unlock("556677");
    const restoredAfterRestart = restartedVault.getConversation(
      moved.vaultConversationId,
    );
    assert.ok(restoredAfterRestart);
    assert.equal(restoredAfterRestart.title, "Private Tax Ledger");
    assert.equal(restoredAfterRestart.messages.length, 2);
    assert.equal(
      restoredAfterRestart.messages[0]?.content,
      "Please track COBALT_PRIVATE_LEDGER_8842 for my private taxes.",
    );

    const restartedRuntime = await FounderDesktopRuntime.create(
      dir,
      session,
      principalState,
      1,
      undefined,
      {
        createBoundedProviderAdapter: createAdapter,
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        privateVault: restartedVault,
      },
    );
    activeRuntime = restartedRuntime;
    assert.equal(
      restartedRuntime.getConversations().some((c) => c.id === regularConvId),
      false,
    );
    await assert.rejects(() => restartedRuntime.getConversation(regularConvId));

    restartedRuntime.close();
    activeRuntime = undefined;
    restartedVault.close();
    activeVault = undefined;
  } finally {
    try {
      activeRuntime?.close();
    } catch {
      // already closed
    }
    try {
      activeVault?.close();
    } catch {
      // already closed
    }
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

test("FounderDesktopRuntime: Claude CLI MCP opt-in setting persists in localState across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-claude-cli-mcp-"));
  let activeRuntime: FounderDesktopRuntime | undefined;
  try {
    const runtime1 = await FounderDesktopRuntime.create(
      dir,
      session,
      undefined,
      1,
      undefined,
      {
        detectLocalClis: async () => [
          {
            command: "claude",
            displayName: "Claude Code CLI",
            executablePath: "C:\\Program Files\\Claude\\claude.exe",
            id: "claude-cli",
            installHint: "Install Claude Code CLI",
            installed: true,
            loginHint: "Run claude login",
            version: "1.0.0",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    activeRuntime = runtime1;

    const installedDiscovery: ListLocalClaudeCliMcpConnectorsOptionsV1 = {
      execFileImplementation: async () => ({
        stdout:
          "gmail: https://gmail.mcp.local/sse?token=secret_1 (SSE) - Connected\n",
      }),
      resolveCommand: async () => "C:\\Program Files\\Claude\\claude.exe",
    };
    const missingDiscovery: ListLocalClaudeCliMcpConnectorsOptionsV1 = {
      execFileImplementation: async () => ({ stdout: "" }),
      resolveCommand: async () => undefined,
    };

    const initial =
      await runtime1.getClaudeCliMcpConnectorsState(installedDiscovery);
    assert.equal(initial.enabled, false);
    assert.equal(initial.cliInstalled, true);
    assert.deepEqual(initial.connectors, [
      { name: "gmail", status: "connected", transport: "sse" },
    ]);
    assert.equal(JSON.stringify(initial).includes("secret_1"), false);
    assert.equal(
      initial.complianceNotice,
      CLAUDE_CLI_CONNECTORS_COMPLIANCE_NOTICE_V1,
    );

    await assert.rejects(
      () =>
        runtime1.setClaudeCliMcpConnectorsEnabled("yes", installedDiscovery),
      TypeError,
    );

    const enabled = await runtime1.setClaudeCliMcpConnectorsEnabled(
      true,
      installedDiscovery,
    );
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.cliInstalled, true);
    assert.deepEqual(enabled.connectors, [
      { name: "gmail", status: "connected", transport: "sse" },
    ]);

    runtime1.close();
    activeRuntime = undefined;

    const runtime2 = await FounderDesktopRuntime.create(
      dir,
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
    activeRuntime = runtime2;

    const afterRestart =
      await runtime2.getClaudeCliMcpConnectorsState(missingDiscovery);
    assert.equal(afterRestart.enabled, true);
    assert.equal(afterRestart.cliInstalled, false);
    assert.deepEqual(afterRestart.connectors, []);

    const disabled = await runtime2.setClaudeCliMcpConnectorsEnabled(
      false,
      missingDiscovery,
    );
    assert.equal(disabled.enabled, false);

    runtime2.close();
    activeRuntime = undefined;
  } finally {
    try {
      activeRuntime?.close();
    } catch {
      // already closed
    }
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});
