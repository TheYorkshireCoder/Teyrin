import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import type {
  DiscoveredLocalModelV1,
  LocalCliDetectionV1,
} from "@teyrin/model-fabric";

import * as providerOps from "../src/main/founder-runtime-providers.js";
import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  NO_AI_CONNECTED_MESSAGE,
  safeChatError,
} from "../src/main/chat-errors.js";
import { buildOnboardingWorkforceRoutes } from "../src/main/onboarding.js";
import {
  openProviderSignIn,
  providerSetup,
} from "../src/main/provider-sign-in.js";

const TEST_ENCRYPTION: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

const TEST_SESSION: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-06T06:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_onboarding",
  expiresAt: "2099-12-06T06:00:00.000Z",
  processInstanceId: "process_onboarding",
  scope: {
    tenantId: "tenant_1",
    userId: "user_1",
    workspaceId: "workspace_1",
  },
  sessionId: "session_onboarding",
  transport: "electron-ipc",
};

const CLAUDE_READY: LocalCliDetectionV1 = {
  authStatus: "authenticated",
  authSummary: "Authenticated via official Claude subscription.",
  command: "claude",
  defaultModel: "claude-cli-default",
  displayName: "Claude (Subscription)",
  id: "claude-cli",
  installHint: "npm i -g @anthropic-ai/claude-code",
  installed: true,
  loginHint: "Run `claude` in a terminal to sign in.",
  models: [
    {
      id: "claude-cli-default",
      isDefault: true,
      label: "Claude Default",
      tier: "strong",
    },
    { id: "sonnet", label: "Claude Sonnet", tier: "strong" },
  ],
  nativeSessionProtocol: "claude-stream-json",
  resolvedSource: "homebrew",
  supportsNativeSession: true,
};

const CODEX_READY: LocalCliDetectionV1 = {
  authStatus: "authenticated",
  authSummary: "Authenticated via ChatGPT / Codex subscription.",
  command: "codex",
  defaultModel: "codex-cli-default",
  displayName: "ChatGPT / Codex (Subscription)",
  id: "codex-cli",
  installHint: "npm i -g @openai/codex",
  installed: true,
  loginHint: "Run `codex` in a terminal to sign in.",
  models: [
    {
      id: "codex-cli-default",
      isDefault: true,
      label: "Codex Default",
      tier: "strong",
    },
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", tier: "strong" },
  ],
  nativeSessionProtocol: "codex-app-server",
  resolvedSource: "homebrew",
  supportsNativeSession: true,
};

const GEMINI_EXPIRED: LocalCliDetectionV1 = {
  authStatus: "expired",
  authSummary: "Subscription session expired — sign in again.",
  command: "gemini",
  defaultModel: "gemini-cli-default",
  displayName: "Google Gemini (Subscription)",
  id: "gemini-cli",
  installHint: "npm i -g @google/gemini-cli",
  installed: true,
  loginHint: "Run `gemini` in a terminal to sign in.",
};

test("buildOnboardingWorkforceRoutes builds an independent multi-provider workforce without API keys and respects owner locks", () => {
  const { configuredRoles, routes } = buildOnboardingWorkforceRoutes({
    approvedProviders: ["claude-cli", "codex-cli", "gemini-cli"],
    clis: [CLAUDE_READY, CODEX_READY, GEMINI_EXPIRED],
    currentRoutes: {
      repair: {
        locked: true,
        model: "sonnet",
        providerId: "claude-cli",
      },
    },
    localDiscovery: {
      diskModels: [],
      models: [],
      scannedAt: "2026-12-06T12:00:00.000Z",
      servers: [],
    },
  });

  // Architect and Reviewer stay distinct across Claude + Codex, expired CLI is skipped, locked repair stays intact, and subscription CLIs are never assigned to background.
  assert.equal(routes.architect?.providerId, "claude-cli");
  assert.equal(routes.reviewer?.providerId, "codex-cli");
  assert.equal(routes.background, undefined);
  assert.equal(routes.repair?.locked, true);
  assert.equal(routes.repair?.providerId, "claude-cli");
  assert.equal(configuredRoles.includes("architect"), true);
  assert.equal(configuredRoles.includes("reviewer"), true);
  assert.equal(configuredRoles.includes("repair"), false);
  assert.equal(
    Object.values(routes).some((r) => r?.providerId === "gemini-cli"),
    false,
  );
});

test("FounderDesktopRuntime fresh-profile onboarding discovers authenticated Claude Code + Codex, configures workforce without API keys, and preserves guardrails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-onboarding-runtime-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [CLAUDE_READY, CODEX_READY, GEMINI_EXPIRED],
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
    },
  );

  try {
    const initial = await runtime.getOnboardingState(false);
    assert.equal(initial.shouldPrompt, true);
    assert.equal(initial.apiKeysOptional, true);
    assert.deepEqual(initial.configuredApiKeyProviders, []);
    assert.equal(
      initial.providers.find((p) => p.id === "claude-cli")?.statusLabel,
      "Ready",
    );
    assert.equal(
      initial.providers.find((p) => p.id === "codex-cli")?.statusLabel,
      "Ready",
    );
    assert.equal(
      initial.providers.find((p) => p.id === "gemini-cli")?.statusLabel,
      "Session expired",
    );
    assert.equal(
      initial.providers.find((p) => p.id === "claude-cli")?.approved,
      true,
    );
    assert.equal(
      initial.providers.find((p) => p.id === "gemini-cli")?.approved,
      false,
    );

    const completed = await runtime.completeOnboarding({
      approvedProviders: ["claude-cli", "codex-cli"],
      confidentialCloudProviders: [],
      dismiss: false,
    });
    assert.equal(completed.completed, true);
    assert.equal(completed.shouldPrompt, false);
    assert.equal(completed.unattendedSubscriptionAllowed, false);

    // Unchecked confidential cloud providers must actually be blocked!
    const confidentialAllowed = runtime.getConfidentialCloudProviders();
    assert.equal(confidentialAllowed.includes("claude-cli"), false);
    assert.equal(confidentialAllowed.includes("codex-cli"), false);

    // Subscription-first routing & populated workforce ready with zero OpenRouter key.
    const routeTableState = await runtime.getRouteTableState();
    assert.equal(routeTableState.routingPreset, "subscription_first");

    const orch = await runtime.getOrchestrationRoutesState();
    assert.equal(orch.routes.architect?.providerId, "claude-cli");
    assert.equal(orch.routes.reviewer?.providerId, "codex-cli");
    assert.equal(orch.routes.background, undefined);
    assert.equal(orch.routes.cloudEscalation?.providerId, "claude-cli");
  } finally {
    await runtime.dispose();
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
});

async function withRuntime(
  clis: () => readonly LocalCliDetectionV1[],
  run: (runtime: FounderDesktopRuntime) => Promise<void>,
  ollamaModels: readonly {
    readonly digest: string;
    readonly modifiedAt: string;
    readonly name: string;
    readonly sizeBytes: number;
  }[] = [],
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-onboarding-connect-"));
  const runtime = await FounderDesktopRuntime.create(
    dir,
    TEST_SESSION,
    undefined,
    1,
    undefined,
    {
      detectLocalClis: async () => [...clis()],
      discoverOllamaModels: async () => ollamaModels,
      encryption: TEST_ENCRYPTION,
    },
  );
  try {
    await run(runtime);
  } finally {
    await runtime.dispose();
    rmSync(dir, {
      force: true,
      maxRetries: 5,
      recursive: true,
      retryDelay: 50,
    });
  }
}

const CLAUDE_SIGNED_OUT: LocalCliDetectionV1 = {
  ...CLAUDE_READY,
  authStatus: "unauthenticated",
  authSummary: "Not signed in.",
};

const usable = async (runtime: FounderDesktopRuntime) =>
  !(await runtime.preflightChat({ prompt: "Plan a weekend in York" }))
    .noAiConnected;

test("with no AI connected, Teyrin says so instead of calling the message private", async () => {
  await withRuntime(
    () => [CLAUDE_SIGNED_OUT],
    async (runtime) => {
      const preflight = await runtime.preflightChat({
        prompt: "Plan a weekend in York",
      });
      assert.equal(preflight.noAiConnected, true);
      assert.equal(preflight.confidentialRouteBlocked, false);
      assert.deepEqual(preflight.warnings, [NO_AI_CONNECTED_MESSAGE]);
      assert.equal(
        safeChatError(new TypeError(NO_AI_CONNECTED_MESSAGE)),
        NO_AI_CONNECTED_MESSAGE,
      );
      await assert.rejects(
        runtime
          .streamChat({
            conversationId: runtime.reserveAttachmentConversation(),
            prompt: "Plan a weekend in York",
          })
          .next(),
        { message: NO_AI_CONNECTED_MESSAGE },
      );
    },
  );
});

test("an AI signed in to after setup is used, and may see private files", async () => {
  let claude = CLAUDE_SIGNED_OUT;
  await withRuntime(
    () => [claude, CODEX_READY],
    async (runtime) => {
      // Setup is finished with ChatGPT alone, unticked for private files.
      await runtime.completeOnboarding({
        approvedProviders: ["codex-cli"],
        confidentialCloudProviders: [],
        dismiss: false,
      });
      const allowed = runtime.getConfidentialCloudProviders();
      assert.equal(allowed.includes("codex-cli"), false);
      assert.equal(
        allowed.includes("claude-cli"),
        true,
        "an AI that was never offered must not be recorded as refused",
      );

      // The owner presses Sign in on Claude's row, then finishes signing in.
      runtime.approveProvider("claude-cli");
      claude = CLAUDE_READY;
      await runtime.listLocalClis(true);
      await runtime.setProviderDisabled("codex-cli", true);
      assert.equal(await usable(runtime), true);
    },
  );
});

test("an AI the owner left out of setup shows as off, and its switch turns it on", async () => {
  await withRuntime(
    () => [CLAUDE_READY],
    async (runtime) => {
      await runtime.completeOnboarding({
        approvedProviders: [],
        confidentialCloudProviders: [],
        dismiss: false,
      });
      assert.equal(await usable(runtime), false);
      const [shown] = await runtime.listLocalClis(false);
      assert.equal(shown?.disabled, true);

      await runtime.setProviderDisabled("claude-cli", false);
      assert.equal(await usable(runtime), true);
      const [now] = await runtime.listLocalClis(false);
      assert.equal(now?.disabled, undefined);
    },
  );
});

test("local models left out of setup are off until switched on, and none installed is no refusal", async (t) => {
  const disabled = async (runtime: FounderDesktopRuntime) =>
    (await runtime.getProviderState()).disabledProviders?.includes("ollama") ??
    false;
  const installed = [
    {
      digest: "sha256:local",
      modifiedAt: "2026-12-01T00:00:00.000Z",
      name: "qwen3:8b",
      sizeBytes: 5_000_000_000,
    },
  ];
  const setup = (approvedProviders: readonly string[]) => ({
    approvedProviders,
    confidentialCloudProviders: [],
    dismiss: false,
  });
  let discoveredModels: readonly DiscoveredLocalModelV1[] = installed.map(
    (model) => ({
      id: model.name,
      label: model.name,
      running: true,
      serverDisplayName: "Ollama",
      serverId: "ollama",
      sizeBytes: model.sizeBytes,
      source: "server",
      tier: "fast",
    }),
  );
  t.mock.method(providerOps, "discoverLocalModels", async () => ({
    diskModels: [],
    models: discoveredModels,
    scannedAt: "2026-12-01T00:00:00.000Z",
    servers: [],
  }));
  await withRuntime(
    () => [CLAUDE_READY],
    async (runtime) => {
      await runtime.completeOnboarding(setup(["claude-cli"]));
      assert.equal(await disabled(runtime), true);
      await runtime.setProviderDisabled("ollama", false);
      assert.equal(await disabled(runtime), false);
    },
    installed,
  );
  await withRuntime(
    () => [CLAUDE_READY],
    async (runtime) => {
      await runtime.completeOnboarding(setup(["claude-cli", "ollama"]));
      assert.equal(await disabled(runtime), false);
    },
    installed,
  );
  discoveredModels = [];
  const installedAfterSetup: typeof installed = [];
  await withRuntime(
    () => [CLAUDE_READY],
    async (runtime) => {
      await runtime.completeOnboarding(setup(["claude-cli"]));
      installedAfterSetup.push(...installed);
      const localProfile = (await runtime.getProviderState()).profiles.find(
        ({ id }) => id === "ollama",
      );
      assert.ok(localProfile);
      assert.notEqual(localProfile.disabled, true);
    },
    installedAfterSetup,
  );
});

test("signing in runs only the maker's own fixed command, for the owner", async () => {
  const opened: { mode: number; script: string }[] = [];
  const open = async (file: string) => {
    opened.push({
      mode: (await stat(file)).mode & 0o777,
      script: await readFile(file, "utf8"),
    });
    await rm(dirname(file), { force: true, recursive: true });
  };
  await openProviderSignIn("claude-cli", open, "darwin");
  assert.match(opened[0]!.script, /^claude auth login$/mu);
  if (process.platform !== "win32") {
    assert.equal(opened[0]!.mode, 0o700);
  }
  for (const refused of ["ollama", "constructor", "claude-cli; rm -rf ~", 7]) {
    await assert.rejects(openProviderSignIn(refused, open, "darwin"));
  }
  await assert.rejects(openProviderSignIn("claude-cli", open, "win32"));
  assert.equal(opened.length, 1);
  assert.equal(providerSetup("codex-cli", true, "darwin").canSignIn, true);
  assert.equal(providerSetup("codex-cli", false, "darwin").canSignIn, false);
  assert.match(providerSetup("ollama", false).getUrl!, /^https:/u);
});

test("a private detail saved in Settings is kept, and its value never comes back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-private-details-"));
  const open = () =>
    FounderDesktopRuntime.create(dir, TEST_SESSION, undefined, 1, undefined, {
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: TEST_ENCRYPTION,
    });
  try {
    let runtime = await open();
    const save = (label: string, value: string) =>
      runtime.savePrivateDetail({ label, value });
    save("Passport number", "1111QX2222");
    // The same name again is a correction, not a second entry.
    assert.deepEqual(save("passport number", "9482QX7731"), [
      { hint: "••••31", label: "passport number" },
    ]);
    assert.throws(() => save("Bank password", "correct horse"), TypeError);
    await runtime.close();
    runtime = await open();
    assert.deepEqual(runtime.getPrivateDetails(), [
      { hint: "••••31", label: "passport number" },
    ]);
    assert.deepEqual(runtime.removePrivateDetail("passport number"), []);
    assert.deepEqual(runtime.getPrivateDetails(), []);
    await runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
