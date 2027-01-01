import { expect, test, type Page } from "@playwright/test";

function mockSettingsTeyrin() {
  let alwaysAllowed: string[] = [];
  let privateDetails: { hint: string; label: string }[] = [];
  let computerSettings = { autoApproveRoutine: false, enabled: true };
  let autoRoutingMode: "balanced" | "best_quality" | "lowest_cost" = "balanced";
  let routeTable: Record<string, { model: string; providerId: string }> = {};
  let companionEnabled = false;

  const baseModels = [
    { label: "Claude Sonnet", model: "sonnet", providerId: "claude-cli" },
    { label: "GPT-5", model: "gpt-5", providerId: "openai" },
  ];
  const routeKinds = [
    { kind: "general", label: "Everyday chat" },
    { kind: "coding", label: "Coding & debugging" },
  ];

  const PRESET_MAP: Record<string, readonly string[]> = {
    code_build: ["code.export_to_host", "code.export_artifacts", "code.clone"],
    git_github: [
      "git.fetch",
      "git.pull",
      "git.merge",
      "github.create_pull_request",
      "github.create_issue",
      "github.comment",
      "github.trigger_workflow",
      "github.create_release",
    ],
    app_deploy: [],
    all_builder: [
      "code.export_to_host",
      "code.export_artifacts",
      "code.clone",
      "git.fetch",
      "git.pull",
      "git.merge",
      "github.create_pull_request",
      "github.create_issue",
      "github.comment",
      "github.trigger_workflow",
      "github.create_release",
    ],
  };

  let updateInstalls = 0;
  (window as unknown as { __updateInstalls: () => number }).__updateInstalls =
    () => updateInstalls;

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      appUpdate: {
        chooseFolder: async () => ({ cancelled: true }),
        install: async () => {
          updateInstalls += 1;
          return { installing: true };
        },
        status: async () => ({
          candidate: {
            branch: "fix/review-findings",
            builtAt: "2026-12-08T12:00:00.000Z",
            commit: "d4e5f6a7b8c9",
            dirty: false,
          },
          current: {
            builtAt: "2026-12-01T09:00:00.000Z",
            commit: "a1b2c3d4e5f6",
            dirty: false,
          },
          folder: "/Users/owner/Developer/Teyrin/apps/desktop/release",
          folderChosen: false,
          message: "A newer build is ready to install.",
          schemaVersion: 1,
          state: "available",
        }),
      },
      approvals: {
        clearSessionRules: async () => [],
        list: async () => [],
        onChanged: () => () => undefined,
        sessionRules: async () => [],
      },
      chatLimits: {
        get: async () => ({
          ceilings: {
            maxEstimatedCostUsdCents: 2500,
            maxModelRounds: 150,
            maxToolCalls: 400,
            maxToolCallsPerRound: 24,
          },
          maxEstimatedCostUsdCents: 50,
          maxModelRounds: 24,
          maxToolCalls: 60,
          maxToolCallsPerRound: 12,
        }),
        set: async (next: unknown) => next,
      },
      companion: {
        configureTailscale: async () => ({
          message: "OK",
          ok: true,
          serveCommand: "",
          status: {
            devices: [],
            enabled: companionEnabled,
            keepAwake: false,
            runInTray: true,
            running: companionEnabled,
            link: "unavailable",
            startWithWindows: false,
            tailscaleDnsName: null,
            tailscaleServeActive: false,
          },
        }),
        createPairing: async () => ({
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          qrPath: "M0 0h1v1H0z",
          qrViewBoxSize: 10,
          serverUrl: "https://example.ts.net",
          uri: "teyrin://pair?token=demo",
        }),
        getStatus: async () => ({
          devices: [],
          enabled: companionEnabled,
          keepAwake: false,
          runInTray: true,
          running: companionEnabled,
          link: "unavailable",
          startWithWindows: false,
          tailscaleDnsName: null,
          tailscaleServeActive: false,
        }),
        revokeDevice: async () => ({
          devices: [],
          enabled: companionEnabled,
          keepAwake: false,
          runInTray: true,
          running: companionEnabled,
          link: "unavailable",
          startWithWindows: false,
          tailscaleDnsName: null,
          tailscaleServeActive: false,
        }),
        setConfig: async (patch: { enabled?: boolean }) => {
          if (typeof patch.enabled === "boolean") {
            companionEnabled = patch.enabled;
          }
          return {
            devices: [],
            enabled: companionEnabled,
            keepAwake: false,
            runInTray: true,
            running: companionEnabled,
            link: "unavailable",
            startWithWindows: false,
            tailscaleDnsName: null,
            tailscaleServeActive: false,
          };
        },
      },
      connections: {
        list: async () => [],
      },
      connectors: {
        catalogue: async () => [],
      },
      developer: {
        getState: async () => null,
        onDeviceCode: () => () => undefined,
        refreshState: async () => null,
      },
      google: {
        getState: async () => ({ resources: [] }),
        oauthStatus: async () => ({
          hasClientSecret: false,
          hasCustomClientId: false,
        }),
        refresh: async () => ({ resources: [] }),
      },
      mcp: {
        list: async () => [],
      },
      memory: {
        getState: async () => ({
          automaticMemoryPreference: "on",
          conflicts: [],
          crossProjectRecall: false,
          items: [],
          semanticIndex: {
            backend: "local",
            conversationVectors: 0,
            memoryVectors: 0,
            modelId: "local",
          },
        }),
      },
      microsoft: {
        getState: async () => ({
          authorisationPending: false,
          configured: false,
          connections: [],
        }),
      },
      models: {
        confidentialAccess: {
          get: async () => ({ providers: [] }),
          set: async () => ({ providers: [] }),
        },
        listLocalClis: async () => [],
        scorecard: async () => [],
        setAutoRoutingMode: async (
          mode: "balanced" | "best_quality" | "lowest_cost",
        ) => {
          autoRoutingMode = mode;
          return {
            autoRoutingMode,
            kinds: routeKinds,
            models: baseModels,
            table: routeTable,
          };
        },
      },
      provider: {
        getState: async () => ({
          configured: true,
          endpoint: "https://api.openai.com/v1",
          model: "gpt-5",
          profiles: [],
          provider: "OpenAI",
          researchConfigured: false,
        }),
      },
      routes: {
        get: async () => ({
          autoRoutingMode,
          kinds: routeKinds,
          models: baseModels,
          table: routeTable,
        }),
        set: async (
          next: Record<string, { model: string; providerId: string }>,
        ) => {
          routeTable = next;
          return {
            autoRoutingMode,
            kinds: routeKinds,
            models: baseModels,
            table: routeTable,
          };
        },
      },
      privateDetails: {
        list: async () => privateDetails,
        remove: async (label: string) => {
          privateDetails = privateDetails.filter((one) => one.label !== label);
          return privateDetails;
        },
        save: async (detail: { label: string; value: string }) => {
          if (/password/iu.test(detail.label))
            throw new Error("Passwords belong in your password manager.");
          privateDetails = [
            ...privateDetails,
            { hint: `••••${detail.value.slice(-2)}`, label: detail.label },
          ];
          return privateDetails;
        },
      },
      computerControl: {
        getSettings: async () => computerSettings,
        permissions: async () => ({
          accessibility: "denied",
          screenRecording: "granted",
        }),
        openPermissionSettings: async () => undefined,
        setSettings: async (next: {
          autoApproveRoutine: boolean;
          enabled: boolean;
        }) => {
          computerSettings = { ...next };
          return computerSettings;
        },
        state: async () => ({ active: false }),
        stop: async () => undefined,
      },
      toolApprovals: {
        alwaysAllowed: async () => alwaysAllowed,
        askAgain: async (toolName: string) => {
          alwaysAllowed = alwaysAllowed.filter((t) => t !== toolName);
          return alwaysAllowed;
        },
        resetAll: async () => {
          alwaysAllowed = [];
          return alwaysAllowed;
        },
        setPreset: async (presetId: string, enabled: boolean) => {
          const tools = PRESET_MAP[presetId] ?? [];
          if (enabled) {
            alwaysAllowed = [...new Set([...alwaysAllowed, ...tools])];
          } else {
            const drop = new Set(tools);
            alwaysAllowed = alwaysAllowed.filter((t) => !drop.has(t));
          }
          return alwaysAllowed;
        },
        subscriptionGuardrail: {
          get: async () => ({ blockUnattended: true }),
          set: async (blockUnattended: boolean) => ({ blockUnattended }),
        },
      },
      usage: {
        getMonthlyAlert: async () => ({ thresholdUsdCents: null }),
        summary: async () => ({
          month: { costUsd: 0, requests: 0, unpricedRequests: 0 },
          today: { costUsd: 0, requests: 0, unpricedRequests: 0 },
          week: [],
        }),
      },
    },
  });
}

test("U1: Connections header has zero badge/button collision and zero horizontal overflow at 944x615 with sidebar expanded in light and dark themes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 944, height: 615 });
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const tablist = page.getByRole("tablist", { name: "Settings sections" });
  await expect(tablist).toHaveAttribute("aria-orientation", "horizontal");

  await page.getByRole("tab", { name: "Connections" }).click();
  await expect(
    page.getByRole("heading", { name: "Connections" }),
  ).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.setAttribute("data-theme", nextTheme);
    }, theme);

    const badge = page.getByTestId("connected-count");
    const more = page.getByRole("button", { name: "More for connections" });
    const search = page.getByLabel("Filter apps");

    await expect(badge).toBeVisible();
    await expect(more).toBeVisible();
    await expect(search).toBeVisible();

    const geometry = await page.evaluate(() => {
      const badgeEl = document.querySelector('[data-testid="connected-count"]');
      const actionsEl = document.querySelector(
        ".conn-directory .settings-head > :last-child",
      );
      const contentEl = document.querySelector(".settings-content");
      const scrollEl = document.querySelector(".settings-page-scroll");
      if (!badgeEl || !actionsEl || !contentEl || !scrollEl) {
        return null;
      }
      const b = badgeEl.getBoundingClientRect();
      const a = actionsEl.getBoundingClientRect();
      const c = contentEl.getBoundingClientRect();
      const overlapX = Math.max(
        0,
        Math.min(b.right, a.right) - Math.max(b.left, a.left),
      );
      const overlapY = Math.max(
        0,
        Math.min(b.bottom, a.bottom) - Math.max(b.top, a.top),
      );
      return {
        contentWidth: c.width,
        horizontalOverflow: scrollEl.scrollWidth - scrollEl.clientWidth,
        overlapArea: overlapX * overlapY,
      };
    });

    expect(geometry).not.toBeNull();
    expect(geometry!.overlapArea).toBe(0);
    expect(geometry!.horizontalOverflow).toBeLessThanOrEqual(1);
    expect(geometry!.contentWidth).toBeGreaterThanOrEqual(540);
  }
});

test("U6: Settings tabs implement WAI-ARIA roving tabindex, Arrow/Home/End navigation, wrapping, and Tab directly to tabpanel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const tablist = page.getByRole("tablist", { name: "Settings sections" });
  await expect(tablist).toHaveAttribute("aria-orientation", "vertical");

  const modelsTab = page.getByRole("tab", { name: "Models & Keys" });
  const plansTab = page.getByRole("tab", { name: "Plans & Usage" });
  const aboutTab = page.getByRole("tab", { name: "About" });

  await expect(modelsTab).toHaveAttribute("tabindex", "0");
  await expect(plansTab).toHaveAttribute("tabindex", "-1");
  await expect(modelsTab).toHaveAttribute(
    "aria-controls",
    "settings-tabpanel-models",
  );

  await modelsTab.focus();
  await page.keyboard.press("ArrowDown");
  await expect(plansTab).toBeFocused();
  await expect(plansTab).toHaveAttribute("aria-selected", "true");
  await expect(plansTab).toHaveAttribute("tabindex", "0");
  await expect(modelsTab).toHaveAttribute("tabindex", "-1");

  await page.keyboard.press("End");
  await expect(aboutTab).toBeFocused();
  await expect(aboutTab).toHaveAttribute("aria-selected", "true");

  // Wrap from last to first
  await page.keyboard.press("ArrowDown");
  await expect(modelsTab).toBeFocused();
  await expect(modelsTab).toHaveAttribute("aria-selected", "true");

  // Wrap from first to last
  await page.keyboard.press("ArrowUp");
  await expect(aboutTab).toBeFocused();
  await expect(aboutTab).toHaveAttribute("aria-selected", "true");

  await expect(page.getByRole("heading", { name: /^Teyrin/u })).toBeVisible();

  // Home jumps to first tab
  await page.keyboard.press("Home");
  await expect(modelsTab).toBeFocused();
  await expect(modelsTab).toHaveAttribute("aria-selected", "true");

  // Tab exits the tablist directly into the associated tabpanel
  await page.keyboard.press("Tab");
  const panel = page.getByRole("tabpanel");
  await expect(panel).toBeFocused();
  await expect(panel).toHaveAttribute("id", "settings-tabpanel-models");
  await expect(panel).toHaveAttribute("aria-labelledby", "settings-tab-models");
  const search = page.getByRole("searchbox", { name: "Search settings" });
  await search.fill("browser permissions");
  await expect(
    page.getByRole("region", { name: "Settings search results" }),
  ).toContainText("Safety & Spending");
  await search.press("Enter");
  await expect(
    page.getByRole("tab", { name: "Safety & Spending" }),
  ).toHaveAttribute("aria-selected", "true");
});

test("F8/W17, W14, W15, W16, W18, W23: Settings walkthrough improvements", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");

  await page.getByRole("button", { name: "Settings", exact: true }).click();

  // The everyday choice shows first; a model for each kind of work is folded.
  await page
    .getByRole("group", { name: "Models & Keys sections" })
    .getByRole("button", { name: "Which model does what" })
    .click();
  await expect(
    page.getByRole("heading", { name: "How Teyrin picks a model" }),
  ).toBeVisible();
  const byWork = page.getByRole("heading", {
    name: "A model for each kind of work",
  });
  await expect(byWork).toBeHidden();
  await page.getByText("More control", { exact: true }).click();
  await expect(byWork).toBeVisible();

  // MCP servers live inside Connections, folded under "For developers".
  await page.getByRole("tab", { name: "Connections" }).click();
  await expect(page.getByRole("tab", { name: "Plugins (MCP)" })).toHaveCount(0);
  const servers = page.getByRole("region", { name: "MCP servers" });
  await expect(servers).toBeHidden();
  await page.getByText("For developers", { exact: true }).click();
  await expect(servers).toBeVisible();

  // Memories and past chats are brought in from different, plainly named places.
  await page.getByRole("tab", { name: "Memory" }).click();
  await expect(
    page.getByRole("button", { name: "Import memories from another AI" }),
  ).toBeVisible();

  // F8 + W17: Autonomous Builder separates Local vs External GitHub & requires preview
  await page.getByRole("tab", { name: "Safety & Spending" }).click();
  const safetyPanel = page.getByRole("tabpanel");
  await expect(safetyPanel).not.toContainText(
    "stays inside your coding sandbox",
  );
  await expect(
    safetyPanel.getByRole("heading", { name: "Local coding sandbox actions" }),
  ).toBeHidden();
  await safetyPanel
    .getByText("For developers: code and GitHub", { exact: true })
    .click();
  await expect(
    safetyPanel.getByRole("heading", { name: "Local coding sandbox actions" }),
  ).toBeVisible();
  await expect(
    safetyPanel.getByRole("heading", { name: "External GitHub actions" }),
  ).toBeVisible();

  await safetyPanel
    .getByRole("button", { name: "Enable Full Autonomous Builder" })
    .click();
  const preview = safetyPanel.getByRole("region", {
    name: "Preview Full Autonomous Builder permission changes",
  });
  await expect(preview).toBeVisible();
  await expect(preview).not.toContainText("github.create_pull_request");
  await expect(preview).toContainText("External GitHub — still asks");
  await expect(preview).toContainText("code.export_to_host");
  await preview
    .getByRole("button", {
      name: "Confirm & enable Full Autonomous Builder",
    })
    .click();
  await expect(preview).toBeHidden();
  await expect(
    safetyPanel.getByRole("button", { name: "Turn off Autonomous Builder" }),
  ).toBeVisible();

  await expect(
    safetyPanel.getByRole("heading", {
      name: "Keep subscriptions out of automations",
    }),
  ).toBeHidden();
  await safetyPanel
    .getByText("For developers: technical limits", { exact: true })
    .click();
  await expect(
    safetyPanel.getByRole("heading", {
      name: "Keep subscriptions out of automations",
    }),
  ).toBeVisible();
  await expect(
    safetyPanel.getByRole("heading", { name: "Limits for one task" }),
  ).toBeVisible();

  // Backup says in one line what goes in and what stays out.
  await page.getByRole("tab", { name: "Backup & Data" }).click();
  await expect(
    page.getByRole("heading", {
      name: "Bring in chats from ChatGPT or Claude",
    }),
  ).toBeVisible();
  const backup = page.getByRole("region", { name: "Back up", exact: true });
  await expect(backup).toContainText("in one locked file");
  await expect(backup).toContainText(
    /Keys and passwords stay in (Windows Credential Storage|your Mac's Keychain-protected storage)/u,
  );

  await page.getByRole("tab", { name: "Phone" }).click();
  const phone = page.getByRole("switch", { name: "Phone access" });
  await expect(phone).not.toBeChecked();
  await phone.click();
  // Done: it is ticked off, and the next step opens.
  await expect(
    page.getByRole("button", { name: /^Turn on phone access.*done/u }),
  ).toBeVisible();
});

test("Wave 2 Track 3: Gmail Sign in with Google sheet, MCP tool details, scroll reset, Appearance text-size/density, and Memory local-only lock", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const probes = {
      localOnlyCalls: [] as Array<{ id: string; localOnly: boolean }>,
      askAgainCalls: [] as string[],
      googleConnectCalls: 0,
    };
    (window as unknown as Record<string, unknown>).__w2t3 = probes;

    let savedGlobalInstructions = "";
    let memoryItems = [
      {
        category: "fact",
        classification: "internal",
        confidence: 0.9,
        createdAt: "2026-11-27T08:00:00.000Z",
        history: [],
        id: "mem-1",
        localOnly: false,
        pinned: false,
        provenance: [],
        scope: "user_private",
        source: "owner",
        status: "confirmed",
        text: "Personal medical note that should stay local.",
        updatedAt: "2026-11-27T08:00:00.000Z",
        why: "Added by owner",
      },
      {
        category: "fact",
        classification: "internal",
        confidence: 0.7,
        createdAt: "2026-11-27T08:05:00.000Z",
        history: [],
        id: "cand-1",
        localOnly: false,
        pinned: false,
        provenance: [],
        scope: "user_private",
        source: "external",
        status: "candidate",
        text: "Stale test candidate from external repo.",
        updatedAt: "2026-11-27T08:05:00.000Z",
        why: "Detected in repo",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        connections: { list: async () => [] },
        connectors: { catalogue: async () => [] },
        developer: {
          getState: async () => null,
          onDeviceCode: () => () => undefined,
          refreshState: async () => null,
        },
        google: {
          connect: async () => {
            probes.googleConnectCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 250));
            return { resources: [] };
          },
          getState: async () => ({ resources: [] }),
          oauthStatus: async () => ({
            hasClientSecret: true,
            hasCustomClientId: false,
            includedServices: ["gmail", "calendar", "drive"],
            readyForSignIn: true,
            testingModeNotice:
              "Testing-mode Google OAuth apps expire refresh tokens after 7 days until published to Production.",
          }),
          refresh: async () => ({ resources: [] }),
        },
        mcp: {
          list: async () => [
            {
              enabled: true,
              envNames: [],
              headerNames: [],
              id: "mcp-linear-1",
              name: "Linear",
              status: "ready",
              target: "https://mcp.linear.app/mcp",
              tools: ["linear.list_issues", "linear.create_issue"],
              transport: "http",
            },
          ],
          listToolDetails: async () => [
            {
              alwaysAsk: false,
              description: "List active Linear issues.",
              effectClass: "read",
              enabled: true,
              name: "linear.list_issues",
              readOnlyClaim: true,
              serverToolName: "list_issues",
            },
            {
              alwaysAsk: false,
              description: "Create a new Linear issue.",
              effectClass: "write",
              enabled: true,
              name: "linear.create_issue",
              readOnlyClaim: false,
              serverToolName: "create_issue",
            },
          ],
        },
        memory: {
          dismiss: async (recordId: string) => {
            memoryItems = memoryItems.filter((m) => m.id !== recordId);
            return {
              automaticMemoryPreference: "on",
              averageConfidence: 0.9,
              candidates: memoryItems.filter((m) => m.status === "candidate")
                .length,
              conflicts: [],
              crossProjectRecall: false,
              eventChainValid: true,
              items: memoryItems,
              semanticIndex: {
                backend: "local-semantic",
                conversationVectors: 0,
                memoryVectors: 1,
                modelId: "local",
              },
            };
          },
          getGlobalInstructions: async () => savedGlobalInstructions,
          getState: async () => ({
            automaticMemoryPreference: "on",
            averageConfidence: 0.9,
            candidates: 0,
            conflicts: [],
            crossProjectRecall: false,
            eventChainValid: true,
            items: memoryItems,
            semanticIndex: {
              backend: "local-semantic",
              conversationVectors: 0,
              memoryVectors: 1,
              modelId: "local",
            },
          }),
          setGlobalInstructions: async (instructions: string) => {
            savedGlobalInstructions = instructions;
            return savedGlobalInstructions;
          },
          setLocalOnly: async (id: string, localOnly: boolean) => {
            probes.localOnlyCalls.push({ id, localOnly });
            memoryItems = memoryItems.map((m) =>
              m.id === id ? { ...m, localOnly } : m,
            );
            return {
              automaticMemoryPreference: "on",
              averageConfidence: 0.9,
              candidates: 0,
              conflicts: [],
              crossProjectRecall: false,
              eventChainValid: true,
              items: memoryItems,
              semanticIndex: {
                backend: "local-semantic",
                conversationVectors: 0,
                memoryVectors: 1,
                modelId: "local",
              },
            };
          },
        },
        microsoft: {
          getState: async () => ({
            authorisationPending: false,
            configured: false,
            connections: [],
          }),
        },
        models: {
          confidentialAccess: {
            get: async () => ({ providers: [] }),
            set: async () => ({ providers: [] }),
          },
          listLocalClis: async () => [],
          scorecard: async () => [],
        },
        provider: {
          getState: async () => ({
            configured: true,
            endpoint: "https://api.openai.com/v1",
            model: "gpt-5",
            profiles: [],
            provider: "OpenAI",
            researchConfigured: false,
          }),
        },
        routes: {
          get: async () => ({
            autoRoutingMode: "balanced",
            kinds: [],
            models: [],
            table: {},
          }),
        },
        toolApprovals: {
          alwaysAllowed: async () => ["linear.create_issue"],
          askAgain: async (toolName: string) => {
            probes.askAgainCalls.push(toolName);
            return [];
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  // Scroll down on Models & Keys, then switch to Connections and confirm scrollTop resets to 0
  await page.evaluate(() => {
    const el = document.querySelector(".settings-page-scroll");
    if (el) el.scrollTop = 240;
  });
  await page.getByRole("tab", { name: "Connections" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector(".settings-page-scroll")?.scrollTop ?? -1,
      ),
    )
    .toBe(0);

  // 1. Gmail primary Sign in with Google + in-app sheet + secondary IMAP section (without busy bug)
  const gmailRow = page.locator('article[data-connector-id="gmail"]');
  await gmailRow.getByRole("button", { name: "Connect" }).click();
  await expect(
    gmailRow.getByRole("button", { name: "Sign in with Google" }),
  ).toBeVisible();
  await expect(
    gmailRow.locator("summary", {
      hasText: "Other ways to connect (App Password / IMAP)",
    }),
  ).toBeVisible();

  await gmailRow.getByRole("button", { name: "Sign in with Google" }).click();
  const googleSheet = gmailRow.getByRole("region", {
    name: "Google sign-in confirmation and setup",
  });
  await expect(googleSheet).toBeVisible();
  await expect(googleSheet).toContainText("7 days");

  // Open IMAP section while starting Google sign-in and verify IMAP button does NOT flip to "Testing & saving…"
  await gmailRow
    .locator("summary", {
      hasText: "Other ways to connect (App Password / IMAP)",
    })
    .click();
  const continueGoogleBtn = googleSheet.getByRole("button", {
    name: "Continue to Google sign-in",
  });
  await continueGoogleBtn.click();
  await expect(
    gmailRow.getByRole("button", { name: "Test & Save Account" }),
  ).toBeVisible();
  await expect(
    gmailRow.getByRole("button", { name: "Testing & saving…" }),
  ).toHaveCount(0);

  // 2. Connected MCP tool detail drawer with Read / Write badges & Always ask toggle
  const linearRow = page.locator('article[data-connector-id="linear"]');
  await expect(linearRow).toContainText("Connected");
  await linearRow.getByRole("button", { name: "Manage" }).click();
  const toolsPanel = linearRow.getByRole("region", {
    name: "Linear tools and permissions",
  });
  await expect(toolsPanel).toBeVisible();
  await expect(toolsPanel).toContainText("list_issues");
  await expect(toolsPanel).toContainText("Read");
  await expect(toolsPanel).toContainText("create_issue");
  await expect(toolsPanel).toContainText("Write");
  const alwaysAskBox = toolsPanel.getByLabel("Always ask");
  await expect(alwaysAskBox).not.toBeChecked();
  await alwaysAskBox.check();
  await expect(alwaysAskBox).toBeChecked();

  // 3. Memory Custom instructions & Local-only lock toggle
  await page.getByRole("tab", { name: "Memory" }).click();
  const instructionsInput = page.getByTestId("custom-instructions-input");
  await expect(instructionsInput).toBeVisible();
  await instructionsInput.fill("Always answer in simple plain English.");
  await page.getByTestId("save-custom-instructions-btn").click();
  await expect(
    page.getByText("Saved custom instructions for all chats and projects."),
  ).toBeVisible();

  await expect(
    page.getByRole("heading", { name: "Worth remembering?" }),
  ).toBeVisible();
  await page.getByTestId("dismiss-all-candidates-btn").click();
  await expect(page.getByText("Cleared all suggested memories.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Worth remembering?" }),
  ).toHaveCount(0);

  const lockBtn = page.getByRole("button", {
    name: "Lock memory to local models only",
  });
  await expect(lockBtn).toBeVisible();
  await lockBtn.click();
  await expect(
    page.getByRole("button", {
      name: "Unlock memory from local-only mode",
    }),
  ).toHaveAttribute("aria-pressed", "true");

  // 4. Appearance Text size & Density applied to document.documentElement & persisted
  await page.getByRole("tab", { name: "Appearance" }).click();
  await page
    .getByRole("group", { name: "Text size" })
    .getByRole("button", { name: /Large/i })
    .click();
  await page
    .getByRole("group", { name: "Spacing" })
    .getByRole("button", { name: "Tight" })
    .click();

  const datasets = await page.evaluate(() => ({
    density: document.documentElement.dataset.density,
    storedDensity: window.localStorage.getItem("teyrin.appearance.density"),
    storedTextSize: window.localStorage.getItem("teyrin.appearance.textSize"),
    textSize: document.documentElement.dataset.textSize,
  }));
  expect(datasets).toEqual({
    density: "compact",
    storedDensity: "compact",
    storedTextSize: "large",
    textSize: "large",
  });

  const probes = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__w2t3,
  );
  expect(probes).toMatchObject({
    askAgainCalls: ["linear.create_issue"],
    googleConnectCalls: 1,
    localOnlyCalls: [{ id: "mem-1", localOnly: true }],
  });
});

test("Settings → Safety: computer control can be switched off and routine actions auto-approved", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Safety & Spending" }).click();

  const card = page.getByTestId("computer-control-settings");
  await expect(
    card.getByRole("heading", { name: "Computer control" }),
  ).toBeVisible();
  const enabled = card.getByRole("switch", { name: "Computer control" });
  const autoApprove = card.getByRole("switch", {
    name: "Everyday apps without asking",
  });
  await expect(enabled).toBeChecked();
  await expect(autoApprove).not.toBeChecked();
  await expect(card).toContainText("Mail, messages, browsers, passwords");
  // Missing macOS permissions show before anything is tried.
  await expect(
    card.getByTestId("computer-permission-accessibility"),
  ).toContainText("Not allowed");
  await expect(
    card
      .getByTestId("computer-permission-accessibility")
      .getByRole("button", { name: "Open System Settings" }),
  ).toBeVisible();
  await expect(card.getByTestId("computer-permission-screen")).toContainText(
    "Allowed",
  );

  await autoApprove.click();
  await expect(autoApprove).toBeChecked();
  await expect(card.getByRole("status")).toContainText(
    "Everyday apps will run without asking.",
  );

  await enabled.click();
  await expect(enabled).not.toBeChecked();
  await expect(autoApprove).toBeDisabled();
  await expect(card.getByRole("status")).toContainText(
    "Computer control is off.",
  );
});

test("Settings → Safety: a private detail is saved and removed without being shown", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Safety & Spending" }).click();

  const card = page.getByTestId("private-details-settings");
  const save = card.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await card.getByLabel("Name").fill("Bank password");
  await card.getByLabel("Detail", { exact: true }).fill("correct horse");
  await save.click();
  await expect(card.getByRole("status")).toContainText("password manager");

  await card.getByLabel("Name").fill("Passport number");
  await card.getByLabel("Detail", { exact: true }).fill("9482QX7731");
  await save.click();
  await expect(card.getByRole("listitem")).toContainText("••••31");
  await expect(card.getByLabel("Detail", { exact: true })).toHaveValue("");
  await expect(card).not.toContainText("9482");
  await card.getByRole("button", { name: "Remove Passport number" }).click();
  await expect(card.getByRole("listitem")).toHaveCount(0);
});

test("Settings → About offers a newer build and installs it in one click", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About" }).click();

  const card = page.locator('section[aria-labelledby="app-update-heading"]');
  await expect(card).toContainText("a1b2c3d");
  await expect(card).toContainText("d4e5f6a · fix/review-findings");
  await expect(card).toContainText("(found automatically)");
  await expect(card.getByRole("status")).toContainText(
    "A newer build is ready to install.",
  );
  await card.getByRole("button", { name: "Install update & restart" }).click();
  await expect(card.getByRole("status")).toContainText(
    "Teyrin will reopen in a moment.",
  );
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { __updateInstalls: () => number }
      ).__updateInstalls(),
    ),
  ).toBe(1);
  await expect(
    card.getByRole("button", { name: "Check for updates" }),
  ).toBeDisabled();
});

test("Settings → Models & Keys: pausing Antigravity CLI and connected API providers keeps them connected and hides them from Chat", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.addInitScript(() => {
    const disabled = new Set<string>();
    const setDisabledCalls: Array<{ disabled: boolean; providerId: string }> =
      [];
    (
      window as unknown as {
        __setDisabledCalls: Array<{ disabled: boolean; providerId: string }>;
      }
    ).__setDisabledCalls = setDisabledCalls;

    const buildClis = () => [
      {
        configuredDefaultModel: "gemini-2.5-pro",
        defaultModel: "gemini-2.5-pro",
        disabled: disabled.has("antigravity-cli"),
        displayName: "Antigravity CLI",
        id: "antigravity-cli",
        installed: true,
        models: [
          { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", tier: "strong" },
        ],
        version: "1.4.0",
      },
    ];

    const buildProviderState = () => ({
      configured: true,
      disabledProviders: [...disabled],
      endpoint: "https://api.openai.com/v1",
      model: "gpt-5",
      profiles: [
        {
          configured: true,
          configuredDefaultModel: "gpt-5",
          disabled: disabled.has("openai"),
          endpoint: "https://api.openai.com/v1",
          guidance: {
            capabilities: ["chat"],
            description: "OpenAI models",
            recommendedFor: "General tasks",
          },
          id: "openai",
          local: false,
          model: "gpt-5",
          models: ["gpt-5"],
          provider: "OpenAI",
          requiresCredential: true,
        },
        {
          configured: true,
          configuredDefaultModel: "anthropic/claude-sonnet-4",
          disabled: disabled.has("openrouter"),
          endpoint: "https://openrouter.ai/api/v1",
          guidance: {
            capabilities: ["chat"],
            description: "OpenRouter models",
            recommendedFor: "Multi-provider routing",
          },
          id: "openrouter",
          local: false,
          model: "anthropic/claude-sonnet-4",
          models: ["anthropic/claude-sonnet-4"],
          provider: "OpenRouter",
          requiresCredential: true,
        },
        {
          configured: true,
          configuredDefaultModel: "gemini-2.5-pro",
          disabled: disabled.has("antigravity-cli"),
          endpoint: "",
          guidance: {
            capabilities: ["chat"],
            description: "Antigravity CLI",
            recommendedFor: "Local subscription CLI",
          },
          id: "antigravity-cli",
          local: false,
          model: "gemini-2.5-pro",
          models: ["gemini-2.5-pro"],
          provider: "Antigravity CLI",
          requiresCredential: false,
        },
      ],
      provider: "OpenAI",
      researchConfigured: false,
    });

    const teyrin = (
      window as unknown as {
        teyrin: {
          models: Record<string, unknown>;
          provider: Record<string, unknown>;
        };
      }
    ).teyrin;
    teyrin.models.listLocalClis = async () => buildClis();
    teyrin.provider = {
      ...teyrin.provider,
      getState: async () => buildProviderState(),
      setDisabled: async (input: { disabled: boolean; providerId: string }) => {
        setDisabledCalls.push(input);
        if (input.disabled) {
          disabled.add(input.providerId);
        } else {
          disabled.delete(input.providerId);
        }
        return buildProviderState();
      },
    };
  });

  await page.goto("/");

  // Confirm all three providers initially appear in Chat's Model route select.
  const modelRoute = page.getByLabel("Model route");
  await expect(modelRoute).toBeVisible();
  let optionTexts = await modelNames(page);
  expect(optionTexts.some((text) => text.includes("Gemini 2.5 Pro"))).toBe(
    true,
  );
  expect(
    optionTexts.some((text) => text.includes("anthropic/claude-sonnet-4")),
  ).toBe(true);
  expect(optionTexts.some((text) => text.includes("gpt-5"))).toBe(true);

  // Navigate to Settings -> Models & Keys and pause Antigravity CLI + OpenRouter.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Models & Keys" }).click();

  const antigravity = page.getByRole("switch", { name: /^Use .*Antigravity/u });
  await expect(antigravity).toBeChecked();
  await antigravity.click();
  await expect(antigravity).not.toBeChecked();

  const openRouter = page.getByRole("switch", { name: "Use OpenRouter" });
  await expect(openRouter).toBeChecked();
  await openRouter.click();
  // Switched off, but still listed with its key.
  await expect(openRouter).not.toBeChecked();
  await page
    .getByRole("button", { name: "More actions for OpenRouter" })
    .click();
  await expect(
    page.getByRole("menuitem", { name: /Replace key/u }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Return to Chat and confirm Antigravity CLI and OpenRouter are hidden while OpenAI stays available.
  await page.getByRole("button", { name: "New chat" }).click();
  optionTexts = await modelNames(page);
  expect(optionTexts.some((text) => text.includes("Gemini 2.5 Pro"))).toBe(
    false,
  );
  expect(
    optionTexts.some((text) => text.includes("anthropic/claude-sonnet-4")),
  ).toBe(false);
  expect(optionTexts.some((text) => text.includes("gpt-5"))).toBe(true);

  // Re-enable Antigravity CLI from Settings and verify it returns to Chat.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Models & Keys" }).click();
  await antigravity.click();
  await expect(antigravity).toBeChecked();

  await page.getByRole("button", { name: "New chat" }).click();
  optionTexts = await modelNames(page);
  expect(optionTexts.some((text) => text.includes("Gemini 2.5 Pro"))).toBe(
    true,
  );

  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            __setDisabledCalls: Array<{
              disabled: boolean;
              providerId: string;
            }>;
          }
        ).__setDisabledCalls,
    ),
  ).toEqual([
    { providerId: "antigravity-cli", disabled: true },
    { providerId: "openrouter", disabled: true },
    { providerId: "antigravity-cli", disabled: false },
  ]);
});

test("Settings → Models & Keys: models on this computer can be switched off and on", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.addInitScript(() => {
    let off = false;
    const calls: unknown[] = [];
    (window as unknown as { __localCalls: unknown[] }).__localCalls = calls;
    const state = () => ({
      configured: true,
      disabledProviders: off ? ["ollama"] : [],
      endpoint: "http://127.0.0.1:11434",
      model: "llama3.2:latest",
      profiles: [
        {
          configured: true,
          disabled: off,
          endpoint: "http://127.0.0.1:11434",
          guidance: {
            capabilities: ["chat"],
            description: "Local models",
            recommendedFor: "Private work",
          },
          id: "ollama",
          local: true,
          model: "llama3.2:latest",
          models: ["llama3.2:latest"],
          provider: "Ollama (Local)",
          requiresCredential: false,
        },
      ],
      provider: "Ollama (Local)",
      researchConfigured: false,
    });
    const teyrin = (
      window as unknown as { teyrin: { provider: Record<string, unknown> } }
    ).teyrin;
    teyrin.provider = {
      ...teyrin.provider,
      getState: async () => state(),
      setDisabled: async (input: { disabled: boolean; providerId: string }) => {
        calls.push(input);
        off = input.disabled;
        return state();
      },
    };
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Models & Keys" }).click();
  const local = page.getByRole("switch", { name: /^Use models on /u });
  await expect(local).toBeChecked();
  await local.click();
  await expect(local).not.toBeChecked();
  await expect(
    page.getByText("Off. Teyrin leaves them out of every chat."),
  ).toBeVisible();
  await local.click();
  await expect(local).toBeChecked();
  expect(
    await page.evaluate(
      () => (window as unknown as { __localCalls: unknown[] }).__localCalls,
    ),
  ).toEqual([
    { providerId: "ollama", disabled: true },
    { providerId: "ollama", disabled: false },
  ]);
});

test("Automations say before the first run that they wait for the owner's plan", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.addInitScript(() => {
    let blocked = true;
    const approvals = (
      window as unknown as {
        teyrin: { toolApprovals: Record<string, unknown> };
      }
    ).teyrin.toolApprovals;
    approvals.subscriptionGuardrail = {
      get: async () => ({
        ...(blocked ? { automationsBlockedBy: "plan_not_allowed" } : {}),
        blockUnattended: blocked,
      }),
      set: async (next: boolean) => {
        blocked = next;
        return { blockUnattended: next };
      },
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  await expect(page.getByText(/^Automations cannot run yet/u)).toHaveCount(1);
  await page.getByRole("button", { name: "New automation" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Repeat").selectOption("hourly");
  await expect(page.getByTestId("schedule-summary")).toContainText(
    "$0.10 a time",
  );
  await form.getByRole("button", { name: "Allow my plan" }).click();
  await expect(page.getByText(/^Automations cannot run yet/u)).toHaveCount(0);
});

test("Automations say a Claude plan is never used, with nothing to press", async ({
  page,
}) => {
  await page.addInitScript(mockSettingsTeyrin);
  await page.addInitScript(() => {
    (
      window as unknown as {
        teyrin: { toolApprovals: Record<string, unknown> };
      }
    ).teyrin.toolApprovals.subscriptionGuardrail = {
      get: async () => ({
        automationsBlockedBy: "claude_only",
        blockUnattended: true,
      }),
      set: async (next: boolean) => ({ blockUnattended: next }),
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  await expect(
    page.getByText(/Claude plans are never used in automations/u),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow my plan" })).toHaveCount(
    0,
  );
});

/** The model picker's rows, read as a person would: open, look, close. */
async function modelNames(page: Page): Promise<string[]> {
  await page.getByLabel("Model route").click();
  const names = await page
    .getByRole("listbox", { name: "Models" })
    .getByRole("option")
    .allTextContents();
  await page.keyboard.press("Escape");
  return names;
}

test("the phone page never says phone access is off before it knows", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    const status = new Promise((resolve) => {
      w["__answer"] = resolve;
    });
    w["teyrin"] = { companion: { getStatus: () => status } };
  });
  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Phone" }).click();

  await expect(page.getByText("Loading…")).toBeVisible();
  await expect(page.getByText("Turn on phone access")).toHaveCount(0);

  await page.evaluate(() =>
    (window as unknown as { __answer: (value: unknown) => void }).__answer({
      devices: [],
      enabled: false,
    }),
  );
  await expect(page.getByText("Turn on phone access")).toBeVisible();
});
