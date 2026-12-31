import { expect, test } from "@playwright/test";

function mockFirstLaunchOnboardingBridge() {
  const completeCalls: Array<Record<string, unknown>> = [];
  let state = {
    apiKeysOptional: true as const,
    approvedProviders: [] as string[],
    completed: false,
    configuredApiKeyProviders: [] as string[],
    dismissed: false,
    localModelsCount: 0,
    providers: [
      {
        approved: true,
        authStatus: "authenticated" as const,
        authSummary: "Authenticated via official Claude subscription.",
        command: "claude",
        confidentialAllowed: false,
        defaultModel: "claude-cli-default",
        displayName: "Claude (Subscription)",
        id: "claude-cli",
        installHint: "npm i -g @anthropic-ai/claude-code",
        installed: true,
        kind: "subscription" as const,
        loginHint: "Run claude in a terminal to sign in.",
        modelCount: 4,
        resolvedSource: "homebrew",
        statusLabel: "Ready",
        subscriptionRestricted: true,
      },
      {
        approved: true,
        authStatus: "authenticated" as const,
        authSummary: "Authenticated via ChatGPT / Codex subscription.",
        command: "codex",
        confidentialAllowed: false,
        defaultModel: "codex-cli-default",
        displayName: "ChatGPT / Codex (Subscription)",
        id: "codex-cli",
        installHint: "npm i -g @openai/codex",
        installed: true,
        kind: "subscription" as const,
        loginHint: "Run codex in a terminal to sign in.",
        modelCount: 6,
        resolvedSource: "homebrew",
        statusLabel: "Ready",
        subscriptionRestricted: true,
      },
      {
        approved: false,
        authStatus: "unauthenticated" as const,
        authSummary: "Installed; sign in via official CLI to activate.",
        command: "gemini",
        confidentialAllowed: false,
        defaultModel: "gemini-cli-default",
        displayName: "Google Gemini (Subscription)",
        id: "gemini-cli",
        installHint: "npm i -g @google/gemini-cli",
        installed: true,
        kind: "subscription" as const,
        loginHint: "Run gemini in a terminal to sign in with Google.",
        modelCount: 3,
        statusLabel: "Sign in needed",
        subscriptionRestricted: true,
      },
    ],
    shouldPrompt: true,
    unattendedSubscriptionAllowed: false,
  };

  (window as unknown as Record<string, unknown>).__onboardingProbes = () => ({
    completeCalls,
  });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      onboarding: {
        complete: async (input: {
          approvedProviders?: string[];
          confidentialCloudProviders?: string[];
          dismiss?: boolean;
        }) => {
          completeCalls.push(input);
          state = {
            ...state,
            approvedProviders: input.approvedProviders ?? [],
            completed: input.dismiss !== true,
            dismissed: input.dismiss === true,
            shouldPrompt: false,
          };
          return state;
        },
        getState: async () => state,
        refresh: async () => state,
      },
      provider: {
        getState: async () => ({
          configured: false,
          endpoint: "",
          model: "",
          profiles: [],
          provider: "",
          researchConfigured: false,
        }),
      },
    },
  });
}

test("FirstLaunchOnboarding displays discovered subscription statuses, guides sign-in, and approves workforce without API keys", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.goto("/");

  const dialog = page.getByRole("dialog", {
    name: "You’re ready to go",
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Welcome to Teyrin");
  await expect(dialog).not.toContainText("Developer Preview");
  await expect(dialog).toContainText("Claude (Subscription)");
  await expect(dialog).toContainText("ChatGPT / Codex (Subscription)");
  await expect(dialog).toContainText(
    /Teyrin found 2 AI accounts already signed in on this (Mac|PC)\./,
  );
  await expect(dialog).toContainText(
    "Teyrin always asks before it buys anything or deletes your files.",
  );

  // Confidential-file checkboxes start collapsed inside the optional privacy disclosure.
  const claudeConfidential = dialog.getByLabel(
    "Allow confidential files via Claude (Subscription)",
  );
  await expect(claudeConfidential).toBeHidden();

  // Ready subscriptions are pre-approved; submit one-click setup.
  await dialog.getByRole("button", { name: "Start using Teyrin" }).click();
  await expect(dialog).toHaveCount(0);

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __onboardingProbes: () => {
          completeCalls: Array<{
            approvedProviders?: string[];
            confidentialCloudProviders?: string[];
            dismiss?: boolean;
          }>;
        };
      }
    ).__onboardingProbes(),
  );
  expect(probes.completeCalls).toEqual([
    {
      approvedProviders: ["claude-cli", "codex-cli"],
      confidentialCloudProviders: ["claude-cli", "codex-cli"],
      dismiss: false,
    },
  ]);
});

test("FirstLaunchOnboarding keeps confidential cloud opt-out available inside optional privacy disclosure", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.goto("/");

  const dialog = page.getByRole("dialog", {
    name: "You’re ready to go",
  });
  await expect(dialog).toBeVisible();

  await dialog
    .getByText("Confidential files: allowed for 2 of these", {
      exact: true,
    })
    .click();

  const claudeConfidential = dialog.getByLabel(
    "Allow confidential files via Claude (Subscription)",
  );
  await expect(claudeConfidential).toBeVisible();
  await expect(claudeConfidential).toBeChecked();
  await claudeConfidential.uncheck();

  await dialog.getByRole("button", { name: "Start using Teyrin" }).click();
  await expect(dialog).toHaveCount(0);

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __onboardingProbes: () => {
          completeCalls: Array<{
            approvedProviders?: string[];
            confidentialCloudProviders?: string[];
            dismiss?: boolean;
          }>;
        };
      }
    ).__onboardingProbes(),
  );
  expect(probes.completeCalls).toEqual([
    {
      approvedProviders: ["claude-cli", "codex-cli"],
      confidentialCloudProviders: ["codex-cli"],
      dismiss: false,
    },
  ]);
});

test("someone with no AI yet gets buttons, not terminal commands", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.addInitScript(() => {
    const opened: string[] = [];
    let signedIn = false;
    const bridge = (
      window as unknown as {
        teyrin: {
          onboarding: Record<string, (...args: never[]) => Promise<unknown>>;
          openExternal?: (url: string) => Promise<unknown>;
        };
      }
    ).teyrin;
    const getState = bridge.onboarding["getState"]!;
    const card = (changes: Record<string, unknown>) => ({
      approved: false,
      authStatus: "unavailable",
      authSummary: "Not installed on this computer.",
      canSignIn: false,
      command: "x",
      confidentialAllowed: false,
      defaultModel: "x",
      installHint: "npm i -g something",
      installed: false,
      kind: "subscription",
      loginHint: "Run `x` in a terminal to sign in.",
      modelCount: 0,
      statusLabel: "Not installed",
      subscriptionRestricted: true,
      ...changes,
    });
    const state = async () => ({
      ...((await getState()) as object),
      providers: [
        card({
          authStatus: signedIn ? "authenticated" : "unauthenticated",
          authSummary: "Signed in with ChatGPT.",
          canSignIn: true,
          displayName: "ChatGPT / Codex (Subscription)",
          id: "codex-cli",
          installed: true,
          statusLabel: signedIn ? "Ready" : "Sign in needed",
        }),
        card({
          displayName: "Claude (Subscription)",
          getUrl: "https://code.claude.com/docs/en/setup",
          id: "claude-cli",
        }),
        card({
          displayName: "Local Models (Ollama & MLX)",
          getUrl: "https://ollama.com/download",
          id: "ollama",
          kind: "local",
        }),
      ],
    });
    bridge.onboarding["getState"] = state;
    bridge.onboarding["refresh"] = state;
    bridge.onboarding["signIn"] = async (id: string) => {
      opened.push(id);
      signedIn = true;
    };
    bridge.openExternal = async (url) => opened.push(url);
    (window as unknown as { __opened: string[] }).__opened = opened;
  });
  await page.goto("/");

  const dialog = page.getByRole("dialog", {
    name: "Choose an AI to get started",
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText(/npm|terminal/iu);

  await dialog
    .getByRole("button", { name: "Get Claude (Subscription)" })
    .click();
  await dialog
    .getByRole("button", { name: "Sign in to ChatGPT / Codex (Subscription)" })
    .click();
  await expect(dialog).toContainText("Finish in the window that opened");
  expect(
    await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    ),
  ).toEqual(["https://code.claude.com/docs/en/setup", "codex-cli"]);

  // Coming back to Teyrin is enough; there is nothing to press.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const ready = page.getByRole("dialog", { name: "You’re ready to go" });
  await expect(
    ready.getByRole("checkbox", { name: "Use ChatGPT / Codex (Subscription)" }),
  ).toBeChecked();
});

test("choosing an API key leads straight to where it is added", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "You’re ready to go" });
  await dialog.getByText("Connect another AI").click();
  await dialog.getByRole("button", { name: "Add a key" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("tab", { name: "Models & Keys" }),
  ).toHaveAttribute("aria-selected", "true");
});

/** Nothing connected: signed out of Claude, no other app, no key. */
function mockNobodyConnected() {
  const calls: unknown[] = [];
  let connected = false;
  const bridge = (
    window as unknown as { teyrin: Record<string, Record<string, unknown>> }
  ).teyrin;
  const claude = () => ({
    approved: connected,
    authStatus: connected ? "authenticated" : "unauthenticated",
    authSummary: "Signed in with Claude.",
    canSignIn: true,
    command: "claude",
    confidentialAllowed: true,
    defaultModel: "sonnet",
    displayName: "Claude (Subscription)",
    id: "claude-cli",
    installHint: "npm i -g something",
    installed: true,
    kind: "subscription",
    loginHint: "Run `claude` in a terminal to sign in.",
    modelCount: 1,
    models: [{ id: "sonnet", label: "Claude Sonnet", tier: "strong" }],
    statusLabel: connected ? "Ready" : "Sign in needed",
    subscriptionRestricted: true,
  });
  const gemini = {
    ...claude(),
    authStatus: "unavailable",
    canSignIn: false,
    displayName: "Google Gemini (Subscription)",
    getUrl: "https://example.com/gemini",
    id: "gemini-cli",
    installed: false,
  };
  const state = async () => ({
    apiKeysOptional: true,
    approvedProviders: [],
    completed: false,
    configuredApiKeyProviders: [],
    dismissed: false,
    localModelsCount: 0,
    providers: [claude(), gemini],
    shouldPrompt: true,
    unattendedSubscriptionAllowed: false,
  });
  bridge["onboarding"] = {
    complete: async (input: unknown) => {
      calls.push(input);
      return { ...(await state()), shouldPrompt: false };
    },
    getState: state,
    refresh: state,
    signIn: async (id: string) => {
      calls.push(id);
      connected = true;
    },
  };
  bridge["models"] = {
    ...bridge["models"],
    listLocalClis: async () => [claude(), gemini],
  };
  let runs = 0;
  bridge["chat"] = {
    ...bridge["chat"],
    getConversation: async () => undefined,
    listConversations: async () => [],
    start: async (
      input: { conversationId?: string; prompt: string },
      emit: (payload: unknown) => void,
    ) => {
      if (input.conversationId?.startsWith("pending-")) {
        throw new Error("That chat could not be found.");
      }
      if (input.prompt === "Fail early" && runs === 0) {
        runs += 1;
        throw new Error("Teyrin was still starting.");
      }
      const identity = {
        attemptId: "attempt-1",
        conversationId: "conv-1",
        requestId: "request-1",
        runId: `run-${++runs}`,
        streamId: "stream-1",
        taskId: "task-1",
      };
      emit({ accepted: true, ...identity });
      if (!connected) {
        emit({
          ...identity,
          error: "No AI is connected yet. Connect one to start chatting.",
        });
        return { dispose: () => undefined, identity, stop: async () => true };
      }
      emit({
        ...identity,
        chatEvent: { type: "chat.delta", content: "Two days in York." },
      });
      emit({ ...identity, chatEvent: { type: "chat.completed" } });
      return { dispose: () => undefined, identity, stop: async () => true };
    },
    preflight: async () => ({
      activeFiles: [],
      activeMemoriesCount: 0,
      estimatedTokens: 0,
      ...(connected ? {} : { noAiConnected: true }),
      warnings: connected
        ? []
        : ["No AI is connected yet. Connect one to start chatting."],
    }),
  };
  (window as unknown as { __calls: unknown[] }).__calls = calls;
}

test("a first message that fails before it starts can be sent again", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.addInitScript(mockNobodyConnected);
  await page.goto("/");
  await page.getByRole("button", { name: "Look around first" }).click();
  await page.getByLabel("Message Teyrin").fill("Fail early");
  await page.getByRole("button", { name: "Send message" }).click();
  await page.getByRole("button", { name: "Connect an AI" }).click();
  await page.getByRole("button", { name: /^Sign in to Claude/u }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: "Start using Teyrin" }).click();
  await page.getByRole("button", { name: "Regenerate response" }).click();
  await expect(page.getByText("Two days in York.")).toBeVisible();
});

test("looking around first turns nothing down, and setup is one click away", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.addInitScript(mockNobodyConnected);
  await page.goto("/");
  const dialog = page.getByRole("dialog", {
    name: "Choose an AI to get started",
  });
  await dialog.getByRole("button", { name: "Look around first" }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toEqual([{ dismiss: true }]);

  await page.getByLabel("Message Teyrin").fill("Plan a weekend in York");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Connect an AI first")).toBeVisible();
  await expect(page.getByText(/look private/u)).toHaveCount(0);
  await page.getByRole("button", { name: "Connect an AI" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^Sign in to Claude/u }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    page.getByRole("dialog", { name: "You’re ready to go" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Start using Teyrin" }).click();
  // Once one is connected, the same message can simply be tried again.
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Two days in York.")).toBeVisible();
});

test("Settings offers buttons to connect a subscription, not commands", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.addInitScript(mockNobodyConnected);
  await page.goto("/");
  await page.getByRole("button", { name: "Add a key" }).click();

  // Signed out: no model to pick and no switch that looks on.
  await expect(page.getByLabel("Claude (Subscription) model")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Get Google Gemini (Subscription)" }),
  ).toBeVisible();
  await expect(page.getByText("npm i -g something")).toHaveCount(0);

  await page
    .getByRole("button", { name: "Sign in to Claude (Subscription)" })
    .click();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByLabel("Claude (Subscription) model")).toBeVisible();
  await expect(page.getByText("1 subscription ready to use.")).toBeVisible();
});

test("somebody with a plan signs in and goes straight to their chats", async ({
  page,
}) => {
  await page.addInitScript(mockFirstLaunchOnboardingBridge);
  await page.addInitScript(() => {
    const { teyrin } = window as unknown as {
      teyrin: {
        onboarding: { getState: () => Promise<object> };
        subscription?: unknown;
      };
    };
    const before = teyrin.onboarding.getState;
    teyrin.onboarding.getState = async () => ({
      ...(await before()),
      billingAvailable: true,
      hasTeyrinPlan: false,
    });
    let tries = 0;
    let stop: (() => void) | undefined;
    teyrin.subscription = {
      passkeyCancel: async () => stop?.(),
      passkeySignIn: () =>
        new Promise<void>((done, fail) => {
          tries += 1;
          if (tries === 2) done();
          else stop = () => fail(new Error("The sign-in was cancelled."));
        }),
      status: async () => ({ available: true, state: "none" }),
    };
  });
  await page.goto("/");
  const dialog = page.getByRole("dialog");
  const signIn = dialog.getByRole("button", { name: "Sign in with a passkey" });
  await signIn.click();
  await expect(dialog).toContainText("Finish in your browser");
  await dialog.getByRole("button", { exact: true, name: "Cancel" }).click();
  await expect(dialog.getByRole("alert")).toContainText("cancelled");
  await signIn.click();
  await expect(dialog).toHaveCount(0);
});
