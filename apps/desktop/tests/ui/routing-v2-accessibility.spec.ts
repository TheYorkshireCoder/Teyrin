import { expect, test } from "@playwright/test";

function mockRoutingV2Bridge() {
  let rejectNextSet = false;
  const setCalls: Array<Record<string, unknown>> = [];
  const rollbackCalls: Array<Record<string, unknown>> = [];

  let routingConfig = {
    approach: "auto" as "auto" | "custom" | "manual",
    customRoles: {} as Record<string, { model: string; providerId: string }>,
    manualFallbackAllowed: false,
    preset: "balanced" as "balanced" | "economy" | "maximum",
    shadowModeEnabled: true,
    shadowSummary: {
      divergenceCount: 1,
      totalObserved: 12,
    },
  };

  let qualifications: Array<Record<string, unknown>> = [
    {
      modelId: "claude-sonnet-4",
      providerId: "claude-cli",
      stage: "production",
    },
    {
      modelId: "gpt-5",
      providerId: "openai",
      stage: "qualified",
    },
    ...Array.from({ length: 12 }, (_, idx) => ({
      modelId: `local-model-${idx + 1}`,
      providerId: "ollama",
      stage: "benchmarked",
    })),
  ];

  const models = [
    {
      label: "Claude Sonnet 4",
      model: "claude-sonnet-4",
      providerId: "claude-cli",
    },
    { label: "GPT-5", model: "gpt-5", providerId: "openai" },
  ];

  (window as unknown as Record<string, unknown>).__routingV2Probes = () => ({
    rollbackCalls,
    setCalls,
    setRejectNext: (flag: boolean) => {
      rejectNextSet = flag;
    },
  });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      models: {
        getWorkforcePolicy: async () => ({
          allowPaidFallback: true,
          allowSmallLocalModels: false,
          maxTaskBudgetUsd: 5,
          preferLocalForSimpleTasks: true,
          version: 1,
        }),
        qualification: {
          list: async () => qualifications,
          rollback: async (input: {
            modelId: string;
            providerId: string;
            reason: string;
          }) => {
            rollbackCalls.push(input);
            qualifications = qualifications.map((rec) =>
              rec["modelId"] === input.modelId &&
              rec["providerId"] === input.providerId
                ? { ...rec, stage: "benchmarked" }
                : rec,
            );
            return { ok: true, records: qualifications };
          },
        },
        routingConfig: {
          get: async () => routingConfig,
          set: async (patch: Record<string, unknown>) => {
            setCalls.push(patch);
            if (rejectNextSet) {
              rejectNextSet = false;
              throw new Error("Simulated IPC save failure");
            }
            routingConfig = { ...routingConfig, ...patch };
            return routingConfig;
          },
        },
        confidentialAccess: {
          get: async () => ({ providers: [] }),
          set: async () => ({ providers: [] }),
        },
        listLocalClis: async () => [],
        scorecard: async () => [],
      },
      onboarding: {
        getState: async () => ({
          apiKeysOptional: true,
          approvedProviders: ["claude-cli"],
          completed: true,
          configuredApiKeyProviders: [],
          dismissed: false,
          localModelsCount: 0,
          providers: [],
          shouldPrompt: false,
          unattendedSubscriptionAllowed: false,
        }),
      },
      provider: {
        getState: async () => ({
          configured: true,
          endpoint: "",
          model: "claude-sonnet-4",
          profiles: [],
          provider: "claude-cli",
          researchConfigured: false,
        }),
      },
      routes: {
        get: async () => ({
          autoRoutingMode: "balanced",
          kinds: [
            { kind: "general", label: "Everyday chat" },
            { kind: "coding", label: "Coding & debugging" },
          ],
          models,
          table: {},
        }),
        set: async () => ({
          autoRoutingMode: "balanced",
          kinds: [],
          models,
          table: {},
        }),
      },
    },
  });
}

function mockOnboardingRefreshBridge() {
  const completeCalls: Array<Record<string, unknown>> = [];
  const baseProviders = [
    {
      approved: true,
      authStatus: "authenticated" as const,
      authSummary: "Authenticated via Claude.",
      command: "claude",
      confidentialAllowed: false,
      defaultModel: "claude-cli-default",
      displayName: "Claude (Subscription)",
      id: "claude-cli",
      installHint: "npm i -g @anthropic-ai/claude-code",
      installed: true,
      kind: "subscription" as const,
      loginHint: "Run claude.",
      modelCount: 4,
      resolvedSource: "homebrew",
      statusLabel: "Ready",
      subscriptionRestricted: true,
    },
    {
      approved: true,
      authStatus: "authenticated" as const,
      authSummary: "Authenticated via Codex.",
      command: "codex",
      confidentialAllowed: false,
      defaultModel: "codex-cli-default",
      displayName: "ChatGPT / Codex (Subscription)",
      id: "codex-cli",
      installHint: "npm i -g @openai/codex",
      installed: true,
      kind: "subscription" as const,
      loginHint: "Run codex.",
      modelCount: 6,
      resolvedSource: "homebrew",
      statusLabel: "Ready",
      subscriptionRestricted: true,
    },
    {
      approved: false,
      authStatus: "unauthenticated" as const,
      authSummary: "Sign in needed.",
      command: "gemini",
      confidentialAllowed: false,
      defaultModel: "gemini-cli-default",
      displayName: "Google Gemini (Subscription)",
      id: "gemini-cli",
      installHint: "npm i -g @google/gemini-cli",
      installed: true,
      kind: "subscription" as const,
      loginHint: "Run gemini.",
      modelCount: 3,
      statusLabel: "Sign in needed",
      subscriptionRestricted: true,
    },
  ];

  const initialState = {
    apiKeysOptional: true as const,
    approvedProviders: ["claude-cli", "codex-cli"],
    completed: false,
    configuredApiKeyProviders: [] as string[],
    dismissed: false,
    localModelsCount: 0,
    providers: baseProviders,
    shouldPrompt: true,
    unattendedSubscriptionAllowed: false,
  };

  (window as unknown as Record<string, unknown>).__onboardingRefreshProbes =
    () => ({ completeCalls });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      onboarding: {
        complete: async (input: Record<string, unknown>) => {
          completeCalls.push(input);
          return { ...initialState, completed: true, shouldPrompt: false };
        },
        getState: async () => initialState,
        refresh: async () => ({
          ...initialState,
          providers: baseProviders.map((entry) =>
            entry.id === "gemini-cli"
              ? {
                  ...entry,
                  authStatus: "authenticated" as const,
                  authSummary: "Authenticated via Google.",
                  statusLabel: "Ready",
                }
              : entry,
          ),
        }),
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

test("Who picks the model: one model, one for each role, tested models, and a clear message when saving fails", async ({
  page,
}) => {
  await page.addInitScript(mockRoutingV2Bridge);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Models & Keys" }).click();
  await page.getByRole("button", { name: "Which model does what" }).click();
  await page.getByText("More control", { exact: true }).click();

  const card = page.getByRole("region", { name: "Who picks the model" });
  await expect(card).toContainText("12 compared, 1 different.");

  const approach = card.getByRole("combobox", { name: "Who picks the model" });
  await expect(card.getByLabel("Checker", { exact: true })).toHaveCount(0);
  await approach.selectOption("manual");
  await expect(card.getByLabel("The one to use")).toBeVisible();
  await approach.selectOption("custom");
  await expect(approach).toHaveValue("custom");
  await expect(
    card.getByRole("group", { name: "Planning and coding" }),
  ).toBeVisible();

  for (const role of [
    "Planner",
    "Sorts requests",
    "Everyday chats",
    "Quick answers",
    "Offline chats",
    "Everyday coding",
    "Hard coding",
    "Researcher",
    "Documents",
    "Checker",
    "Tester",
    "Fixer",
  ]) {
    await expect(
      card.getByRole("combobox", { name: role, exact: true }),
    ).toBeVisible();
  }
  await card
    .getByRole("combobox", { name: "Checker", exact: true })
    .selectOption("openai::gpt-5");

  await card.getByRole("switch", { name: "Let another model step in" }).click();
  await card
    .getByRole("switch", { name: "Compare picks in the background" })
    .click();

  const tested = card.getByTestId("model-qualification-list");
  await tested.locator("summary").click();
  await expect(tested.getByRole("listitem")).toHaveCount(12);
  await tested.getByRole("button", { name: "Show all 14" }).click();
  await expect(tested.getByRole("listitem")).toHaveCount(14);
  await tested.getByRole("button", { name: "Show fewer" }).click();
  await expect(tested.getByRole("listitem")).toHaveCount(12);

  await tested
    .getByRole("button", { name: /^Test again first/u })
    .first()
    .click();
  await expect(
    tested.getByRole("listitem").filter({ hasText: "claude-sonnet-4" }).first(),
  ).toContainText("Tested");

  // Trigger IPC rejection and assert a visible error banner is shown.
  await page.evaluate(() => {
    (
      window as unknown as {
        __routingV2Probes: () => { setRejectNext: (flag: boolean) => void };
      }
    )
      .__routingV2Probes()
      .setRejectNext(true);
  });
  await approach.selectOption("auto");
  await expect(page.getByText("Simulated IPC save failure")).toBeVisible();

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __routingV2Probes: () => {
          rollbackCalls: Array<Record<string, unknown>>;
          setCalls: Array<Record<string, unknown>>;
        };
      }
    ).__routingV2Probes(),
  );
  expect(probes.rollbackCalls).toHaveLength(1);
  expect(probes.rollbackCalls[0]).toMatchObject({
    modelId: "claude-sonnet-4",
    providerId: "claude-cli",
  });
  expect(
    probes.setCalls.some((call) => call["manualFallbackAllowed"] === true),
  ).toBe(true);
  expect(
    probes.setCalls.some((call) => call["shadowModeEnabled"] === false),
  ).toBe(true);
});

test("FirstLaunchOnboarding refresh auto-enables newly authenticated providers without re-enabling manually unticked ones", async ({
  page,
}) => {
  await page.addInitScript(mockOnboardingRefreshBridge);
  await page.goto("/");

  const dialog = page.getByRole("dialog", {
    name: "You’re ready to go",
  });
  await expect(dialog).toBeVisible();

  // Owner manually unticks Codex before refreshing.
  const codexCheckbox = dialog.getByRole("checkbox", {
    name: "Use ChatGPT / Codex (Subscription)",
  });
  await codexCheckbox.uncheck();
  await expect(codexCheckbox).not.toBeChecked();

  await dialog.getByRole("button", { name: "Check again" }).click();

  const geminiCheckbox = dialog.getByRole("checkbox", {
    name: "Use Google Gemini (Subscription)",
  });
  await expect(geminiCheckbox).toBeChecked();
  await expect(codexCheckbox).not.toBeChecked();
  await expect(
    dialog.getByRole("button", { name: "Start using Teyrin" }),
  ).toBeVisible();

  await dialog.getByRole("button", { name: "Start using Teyrin" }).click();

  const probes = await page.evaluate(() =>
    (
      window as unknown as {
        __onboardingRefreshProbes: () => {
          completeCalls: Array<{ approvedProviders?: string[] }>;
        };
      }
    ).__onboardingRefreshProbes(),
  );
  expect(probes.completeCalls[0]?.approvedProviders).toEqual([
    "claude-cli",
    "gemini-cli",
  ]);
});

test("Primary views and Settings tabs meet baseline DOM accessibility checks", async ({
  page,
}) => {
  await page.addInitScript(mockRoutingV2Bridge);
  await page.goto("/");

  async function auditAccessibility(surfaceLabel: string) {
    const issues = await page.evaluate((label) => {
      const problems: string[] = [];
      const hasMain = Boolean(document.querySelector("main, [role='main']"));
      const hasNav = Boolean(
        document.querySelector("nav, [role='navigation']"),
      );
      if (!hasMain) problems.push(`${label}: missing main landmark`);
      if (!hasNav) problems.push(`${label}: missing navigation landmark`);

      const isVisible = (el: Element): boolean => {
        const html = el as HTMLElement;
        if (html.hidden || html.getAttribute("aria-hidden") === "true") {
          return false;
        }
        const rect = html.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(html);
        return style.visibility !== "hidden" && style.display !== "none";
      };

      const hasAccessibleName = (el: Element): boolean => {
        const ariaLabel = el.getAttribute("aria-label")?.trim();
        if (ariaLabel) return true;
        const labelledBy = el.getAttribute("aria-labelledby")?.trim();
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
            .join(" ")
            .trim();
          if (text) return true;
        }
        if (
          el instanceof HTMLInputElement ||
          el instanceof HTMLSelectElement ||
          el instanceof HTMLTextAreaElement
        ) {
          if (el.labels && el.labels.length > 0) {
            const labelText = Array.from(el.labels)
              .map((node) => node.textContent?.trim() ?? "")
              .join(" ")
              .trim();
            if (labelText) return true;
          }
          if (el.getAttribute("placeholder")?.trim()) return true;
          if (el.getAttribute("title")?.trim()) return true;
        }
        if (el.textContent?.trim()) return true;
        if (el.getAttribute("title")?.trim()) return true;
        return false;
      };

      const controls = Array.from(
        document.querySelectorAll(
          "button, a[href], input:not([type='hidden']), select, textarea",
        ),
      );
      for (const el of controls) {
        if (!isVisible(el)) continue;
        if (!hasAccessibleName(el)) {
          problems.push(
            `${label}: unnamed <${el.tagName.toLowerCase()}> (${el.className || "no-class"})`,
          );
        }
        const tabIndex = el.getAttribute("tabindex");
        if (tabIndex !== null && Number(tabIndex) > 0) {
          problems.push(
            `${label}: positive tabindex=${tabIndex} on ${el.tagName}`,
          );
        }
      }

      const headings = Array.from(
        document.querySelectorAll("h1, h2, h3, h4, h5, h6"),
      ).filter(isVisible);
      let prevLevel = 0;
      for (const heading of headings) {
        const level = Number(heading.tagName.slice(1));
        if (prevLevel > 0 && level > prevLevel + 1) {
          problems.push(
            `${label}: heading jump h${prevLevel} -> h${level} ("${heading.textContent?.trim().slice(0, 40)}")`,
          );
        }
        prevLevel = level;
      }

      return problems;
    }, surfaceLabel);

    expect(issues, issues.join("\n")).toEqual([]);
  }

  await auditAccessibility("Chat");

  // Confirm keyboard Tab moves focus to an interactive element.
  await page.keyboard.press("Tab");
  const activeTag = await page.evaluate(
    () => document.activeElement?.tagName.toLowerCase() ?? "",
  );
  expect(["button", "a", "input", "select", "textarea"]).toContain(activeTag);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await auditAccessibility("Settings:General");

  await page.getByRole("tab", { name: "Models & Keys" }).click();
  await auditAccessibility("Settings:Models");

  await page.getByRole("button", { name: "Which model does what" }).click();
  await auditAccessibility("Settings:Models:Routing");
});
