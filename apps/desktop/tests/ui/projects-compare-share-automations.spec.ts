import { expect, test } from "@playwright/test";

test("F3 controlled-timing regression: delayed mail and model discovery never overwrite edited project instructions", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let resolveRoutes: ((value: unknown) => void) | undefined;
    let resolveMail: ((value: unknown) => void) | undefined;
    const savedPatches: unknown[] = [];

    const win = window as unknown as Record<string, unknown>;
    win.__savedPatches = savedPatches;
    win.__resolveDelayedProjectDiscovery = () => {
      resolveRoutes?.({
        models: [
          {
            label: "Qwen 2.5 Coder",
            model: "qwen2.5-coder:7b",
            providerId: "ollama",
          },
          {
            label: "Claude Sonnet",
            model: "claude-sonnet-4-5",
            providerId: "anthropic",
          },
        ],
      });
      resolveMail?.([
        {
          email: "owner@example.com",
          id: "mail-1",
          label: "Work Mail",
        },
      ]);
    };

    const catalogue = {
      projects: [
        {
          id: "proj-alpha",
          name: "Alpha Launch",
          status: "active",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
      ],
      selectedProjectId: "proj-alpha",
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
        },
        decisions: {
          list: async () => [],
        },
        files: {
          list: async () => [],
        },
        personalMail: {
          list: () =>
            new Promise((resolve) => {
              resolveMail = resolve;
            }),
        },
        project: {
          getCatalogue: async () => catalogue,
        },
        projectSettings: {
          get: async (projectId: string) => ({
            instructions: "Initial project guidance",
            linkedFiles: [],
            linkedFolders: [],
            projectId,
            updatedAt: "2026-12-01T10:00:00.000Z",
          }),
          save: async (projectId: string, patch: Record<string, unknown>) => {
            savedPatches.push({ patch, projectId });
            return {
              instructions:
                typeof patch["instructions"] === "string"
                  ? patch["instructions"]
                  : "",
              linkedFiles: [],
              linkedFolders: [],
              projectId,
              updatedAt: "2026-12-01T12:00:00.000Z",
            };
          },
        },
        routes: {
          get: () =>
            new Promise((resolve) => {
              resolveRoutes = resolve;
            }),
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();

  await page.locator(".project-card__open").first().click();
  const instructionsBox = page.getByLabel("Project instructions");
  await expect(instructionsBox).toHaveValue("Initial project guidance");

  // Type new instructions BEFORE delayed mail/model discovery resolves
  await instructionsBox.fill("My new project instructions");
  await expect(instructionsBox).toHaveValue("My new project instructions");

  // Resolve delayed routes.get and personalMail.list promises
  await page.evaluate(() => {
    const fn = (
      window as unknown as { __resolveDelayedProjectDiscovery?: () => void }
    ).__resolveDelayedProjectDiscovery;
    fn?.();
  });

  // Verify option lists populated while typed instructions remain untouched
  await expect(
    page
      .getByLabel("Project linked email account")
      .locator("option", { hasText: "Work Mail (owner@example.com)" }),
  ).toHaveCount(1);
  await expect(
    page
      .getByLabel("Project default model")
      .locator("option", { hasText: "Qwen 2.5 Coder (ollama)" }),
  ).toHaveCount(1);
  await expect(instructionsBox).toHaveValue("My new project instructions");

  // Save and verify submitted payload contains the edited instructions
  const about = page.getByRole("complementary", { name: "About this project" });
  await about.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    about.getByRole("button", { name: "Save", exact: true }),
  ).toHaveCount(0);

  const savedPatches = await page.evaluate(
    () =>
      (
        window as unknown as {
          __savedPatches: {
            readonly patch: { readonly instructions?: string };
            readonly projectId: string;
          }[];
        }
      ).__savedPatches,
  );
  expect(savedPatches).toHaveLength(1);
  expect(savedPatches[0]?.projectId).toBe("proj-alpha");
  expect(savedPatches[0]?.patch.instructions).toBe(
    "My new project instructions",
  );
});

test("F6/U3 Model Compare: handles 0 models, 1 model, and >=2 models with distinct routes, preserved owner selection, and duplicate guard", async ({
  page,
}) => {
  // Case 1: 0 eligible concrete models -> disabled with setup hint
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        models: { listLocalClis: async () => [] },
        provider: {
          getState: async () => ({
            profiles: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "Compare two models" }).click();
  const dialog0 = page.getByRole("dialog", {
    name: "Compare two models side-by-side",
  });
  await expect(dialog0).toBeVisible();
  await expect(dialog0).toContainText(
    "No eligible models are ready to compare yet",
  );
  await dialog0.getByLabel("Comparison prompt").fill("Explain TypeScript.");
  await expect(
    dialog0.getByRole("button", { name: "Compare", exact: true }),
  ).toBeDisabled();

  // Case 2: 1 eligible concrete model -> disabled with setup hint
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        models: { listLocalClis: async () => [] },
        provider: {
          getState: async () => ({
            profiles: [
              {
                configured: true,
                id: "ollama",
                local: true,
                model: "qwen2.5-coder:7b",
                models: ["qwen2.5-coder:7b"],
                provider: "Ollama (Local)",
              },
            ],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "Compare two models" }).click();
  const dialog1 = page.getByRole("dialog", {
    name: "Compare two models side-by-side",
  });
  await expect(dialog1).toContainText("Only 1 eligible model");
  await expect(dialog1).toContainText("Ollama (Local) · qwen2.5-coder:7b");
  await dialog1.getByLabel("Comparison prompt").fill("Explain TypeScript.");
  await expect(
    dialog1.getByRole("button", { name: "Compare", exact: true }),
  ).toBeDisabled();

  // Case 3: >=2 models -> distinct concrete routes auto-populated, owner choice preserved, same-route disables Compare
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          start: async (
            input: Record<string, unknown>,
            onEvent: (event: unknown) => void,
          ) => {
            const w = window as unknown as {
              __compareStarts?: Record<string, unknown>[];
            };
            (w.__compareStarts ??= []).push(input);
            onEvent({
              chatEvent: {
                type: "chat.routed",
                route: { model: "raw-model-id" },
              },
            });
            onEvent({
              chatEvent: { type: "chat.delta", content: "An answer" },
            });
            onEvent({
              chatEvent: { type: "chat.completed", usage: { costUsd: 0 } },
            });
            return { dispose: () => undefined, stop: async () => true };
          },
        },
        models: { listLocalClis: async () => [] },
        provider: {
          getState: async () => ({
            profiles: [
              {
                configured: true,
                id: "ollama",
                local: true,
                model: "qwen2.5-coder:7b",
                models: ["qwen2.5-coder:7b", "llama3.2:latest"],
                provider: "Ollama (Local)",
              },
              {
                configured: true,
                id: "anthropic",
                local: false,
                model: "claude-sonnet-4-5",
                models: ["claude-sonnet-4-5"],
                provider: "Anthropic",
              },
            ],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "Compare two models" }).click();
  const dialog2 = page.getByRole("dialog", {
    name: "Compare two models side-by-side",
  });
  await expect(dialog2).toBeVisible();

  const selectA = dialog2.getByLabel("Model A", { exact: true });
  const selectB = dialog2.getByLabel("Model B", { exact: true });
  const initialA = await selectA.inputValue();
  const initialB = await selectB.inputValue();
  expect(initialA).toBeTruthy();
  expect(initialB).toBeTruthy();
  expect(initialA).not.toBe(initialB);
  expect(initialA).not.toBe("auto");
  expect(initialB).not.toBe("auto");

  // Resolved concrete routes shown clearly
  const routesSummary = dialog2.getByLabel("Resolved model routes");
  await expect(routesSummary).toContainText(
    "Ollama (Local) · qwen2.5-coder:7b",
  );
  await expect(routesSummary).toContainText("Anthropic · claude-sonnet-4-5");

  // Owner chooses a different Model B and it is preserved
  await selectB.selectOption("ollama|llama3.2:latest");
  await expect(selectB).toHaveValue("ollama|llama3.2:latest");
  await dialog2.getByLabel("Comparison prompt").fill("Compare concurrency.");
  const compareBtn = dialog2.getByRole("button", {
    name: "Compare",
    exact: true,
  });
  await expect(compareBtn).toBeEnabled();

  // Both runs stay out of the chat list, keep the friendly name and show no $0.
  await compareBtn.click();
  await expect(dialog2.getByText("An answer")).toHaveCount(2);
  await expect(dialog2).not.toContainText("raw-model-id");
  await expect(dialog2.getByText(/^\$0/u)).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { __compareStarts: { privacyMode?: string }[] }
      ).__compareStarts.map(({ privacyMode }) => privacyMode),
    ),
  ).toEqual(["incognito", "incognito"]);

  // Choosing the same concrete model for both disables Compare with clear notice
  await selectB.selectOption(initialA);
  await expect(dialog2).toContainText(
    "Both selectors point to the same model. Choose two different models to compare side-by-side.",
  );
  await expect(compareBtn).toBeDisabled();
});

test("F7-UI + W12 Automations: default 'Your automations' view, 3-step draft preview creates zero schedule/charge, and Once validation", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const createdCalls: unknown[] = [];
    (window as unknown as Record<string, unknown>).__scheduleCreates =
      createdCalls;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "proj-alpha",
                name: "Alpha Launch",
                revision: 1,
                selected: true,
                status: "active",
                updatedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
            revision: 1,
          }),
        },
        skills: {
          list: async () => [
            {
              body: "Prepare morning brief.",
              canModifyPermissions: false,
              category: "Daily",
              description: "Morning brief recipe",
              inputs: [],
              mode: "ask",
              name: "morning-brief",
              readOnly: false,
              slashCommand: "/morning-brief",
              source: "built_in",
              title: "Morning Executive Brief",
              trust: "built_in",
              version: 1,
            },
          ],
        },
        schedule: {
          create: async (input: unknown) => {
            createdCalls.push(input);
            return { scheduleId: "sched-new" };
          },
          list: async () => [
            {
              budget: {
                maxCostUsdCentsPerRun: 25,
                maxDurationMs: 300_000,
                maxRunsPerDay: 1,
              },
              cadence: { kind: "daily", localTime: "08:30" },
              history: [
                {
                  costUsdCents: 3,
                  occurrenceAt: "2026-12-01T08:30:00.000Z",
                  runId: "run-ok-1",
                  startedAt: "2026-12-01T08:30:00.000Z",
                  status: "completed",
                },
              ],
              name: "Existing Morning Brief",
              nextRunAt: "2026-12-23T08:30:00.000Z",
              prompt: "Summarise today's priorities.",
              revision: 1,
              scheduleId: "sched-existing-1",
              status: "active",
              taskCapability: "analyse",
              timeZone: "Europe/London",
            },
            {
              budget: {
                maxCostUsdCentsPerRun: 25,
                maxDurationMs: 300_000,
                maxRunsPerDay: 1,
              },
              cadence: { kind: "daily", localTime: "09:00" },
              history: [
                {
                  costUsdCents: 0,
                  errorCode: "missed_run_skipped",
                  occurrenceAt: "2026-12-21T09:00:00.000Z",
                  runId: "run-skip-1",
                  startedAt: "2026-12-21T09:00:00.000Z",
                  status: "skipped",
                },
              ],
              name: "Release readiness blocker",
              nextRunAt: "2026-12-23T09:00:00.000Z",
              prompt: "Summarise open release risks.",
              revision: 1,
              scheduleId: "sched-attention-1",
              status: "active",
              taskCapability: "analyse",
              timeZone: "Europe/London",
            },
            {
              budget: {
                maxCostUsdCentsPerRun: 25,
                maxDurationMs: 300_000,
                maxRunsPerDay: 1,
              },
              cadence: { daysOfWeek: [5], kind: "weekly", localTime: "16:00" },
              history: [],
              name: "Paused Weekly Review",
              prompt: "Summarise the week.",
              revision: 1,
              scheduleId: "sched-paused-1",
              status: "paused",
              taskCapability: "analyse",
              timeZone: "Europe/London",
            },
          ],
        },
      },
    });
  });

  await page.setViewportSize({ height: 900, width: 1280 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();

  // One list. Whatever went wrong comes first, with a button that fixes it.
  const rows = page
    .getByRole("list", { name: "Your automations" })
    .locator(":scope > li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Release readiness blocker");
  await expect(rows.nth(0).getByRole("alert")).toContainText(
    "Teyrin was closed or the computer was asleep",
  );
  await expect(
    rows.nth(0).getByRole("button", { name: "Run it now" }),
  ).toBeVisible();
  await expect(rows.nth(1)).toContainText("Every day at 08:30");
  await expect(rows.nth(2)).toContainText("Paused Weekly Review");
  await expect(
    rows.nth(2).getByRole("switch", { name: "Paused Weekly Review is on" }),
  ).not.toBeChecked();
  await page.screenshot({
    fullPage: true,
    path: testInfo.outputPath("automations-your-list.png"),
  });

  const form = page.getByRole("dialog", { name: "New automation" });
  await page.getByTestId("create-automation-top-btn").click();
  const turnOn = form.getByRole("button", { name: "Turn on" });
  await expect(turnOn).toBeDisabled();
  await form
    .getByLabel("What should Teyrin do?")
    .fill("Check release readiness.");
  await expect(form.getByTestId("schedule-summary")).toContainText(
    "cannot send, publish, delete or buy anything",
  );
  await expect(turnOn).toBeEnabled();

  // Once, with no date, says so in plain words.
  await form.getByLabel("Repeat").selectOption("once");
  await form.getByLabel("Date and time").fill("");
  await expect(form.getByRole("alert")).toContainText(/date and time/u);
  await expect(form.getByText(/Invalid time value/iu)).toHaveCount(0);
  await expect(turnOn).toBeDisabled();

  // Weekly needs at least one day.
  await form.getByLabel("Repeat").selectOption("weekly");
  const daysGroup = form.getByRole("group", { name: "Days of the week" });
  await daysGroup.getByRole("button", { name: "Mon" }).click();
  await expect(form.getByRole("alert")).toContainText("Pick at least one day.");
  await daysGroup.getByRole("button", { name: "Mon" }).click();
  await daysGroup.getByRole("button", { name: "Wed" }).click();
  await expect(form.getByTestId("schedule-summary")).toContainText(
    /\$0\.25 a time at most/u,
  );

  // Everything else keeps a sensible answer, folded away.
  await expect(form.getByLabel("Cost limit each time")).toBeHidden();
  await form.getByText("More options", { exact: true }).click();
  await expect(form.getByLabel("Cost limit each time")).toBeVisible();
  await expect(form.getByLabel("Time limit")).toBeVisible();
  await expect(form.getByLabel("Most runs in a day")).toBeVisible();
  await expect(form.getByLabel("If it is missed")).toBeVisible();
  await form.getByLabel("Project").selectOption("proj-alpha");
  await form.getByLabel("Skill").selectOption("morning-brief");
  await page.screenshot({
    fullPage: true,
    path: testInfo.outputPath("automations-form.png"),
  });

  // Nothing is made until the owner turns it on.
  const createdCalls = await page.evaluate(
    () =>
      (window as unknown as { __scheduleCreates: unknown[] }).__scheduleCreates,
  );
  expect(createdCalls).toHaveLength(0);
  await turnOn.click();
  await expect(form).toBeHidden();
  await expect(
    page.getByText("Check release readiness is on.", { exact: true }),
  ).toBeVisible();
  const created = await page.evaluate(
    () =>
      (window as unknown as { __scheduleCreates: unknown[] }).__scheduleCreates,
  );
  expect(created).toEqual([
    expect.objectContaining({
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 300_000,
        maxRunsPerDay: 1,
      },
      cadence: { daysOfWeek: [1, 3], kind: "weekly", localTime: "09:00" },
      name: "Check release readiness",
      prompt: "Check release readiness.",
      skillRef: { skillId: "morning-brief", skillVersion: 1 },
      sourceIds: ["proj-alpha"],
      taskCapability: "analyse",
    }),
  ]);
});

test("an empty Automations page starts with ideas", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        schedule: {
          create: async () => ({ scheduleId: "unused" }),
          list: async () => [],
        },
      },
    });
  });

  await page.setViewportSize({ height: 860, width: 1280 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();

  await expect(
    page.getByRole("heading", { name: "Start with one of these" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Morning brief/u }).click();
  const form = page.getByRole("dialog", { name: "New automation" });
  await form.getByText("More options", { exact: true }).click();
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
    "Morning brief",
  );
});

test("sharing a project: choose what is seen, send a link, and take it back", async ({
  page,
}) => {
  await page.addInitScript(() => {
    interface Shared {
      excluded: string[];
      included: string[];
      newItems: boolean;
    }
    const at = "2026-12-30T10:00:00.000Z";
    const calls: unknown[] = [];
    const listeners = new Set<(change: object) => void>();
    let share: Record<string, unknown> | null = null;
    let invites: object[] = [];
    let messages: object[] = [];
    const view = () =>
      share && {
        invites,
        link: invites.length > 0 ? "online" : "off",
        members:
          invites.length > 0
            ? [
                {
                  connected: true,
                  displayName: "Sam",
                  id: "guest-1",
                  inviteId: "invite-1",
                  joinedAt: at,
                  removed: false,
                  role: "editor",
                },
              ]
            : [],
        name: "Kitchen",
        paused: false,
        projectId: "kitchen",
        unreadMessages: 0,
        ...share,
      };
    const tell = () => {
      for (const listener of listeners) listener({ projectId: "kitchen" });
    };
    Object.assign(window, {
      shareCalls: calls,
      writeAsGuest: (text: string) => {
        messages = [
          ...messages,
          { at, authorName: "Sam", fromOwner: false, id: text, text },
        ];
        tell();
      },
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        collab: {
          createInvite: async (input: { role: string }) => {
            calls.push(["invite", input]);
            invites = [
              {
                active: true,
                createdAt: at,
                expiresAt: "2027-01-07T10:00:00.000Z",
                id: "invite-1",
                memberCount: 1,
                role: input.role,
              },
            ];
            return { link: "https://teyrin.app/share/#link=abc&token=xyz" };
          },
          createOrUpdateShare: async (input: { shared: Shared }) => {
            if (input.shared.excluded.includes("chat-fail")) {
              throw new Error("The disk is full.");
            }
            calls.push(["share", input.shared]);
            share = { shared: input.shared };
            return view();
          },
          endShare: async () => {
            calls.push(["end"]);
            share = null;
            invites = [];
          },
          getState: async () => {
            const current = view();
            return current && { messages, share: current };
          },
          listItems: async () => [
            { id: "chat-a", kind: "chat", title: "Quotes", updatedAt: at },
            { id: "chat-b", kind: "chat", title: "My budget", updatedAt: at },
            { id: "chat-fail", kind: "chat", title: "Colours", updatedAt: at },
            {
              chatIds: ["chat-b"],
              id: "file-b",
              kind: "file",
              title: "Budget sheet",
              updatedAt: at,
            },
            {
              id: "file-c",
              kind: "file",
              title: "Bank letter.pdf",
              updatedAt: at,
              uploaded: true,
            },
          ],
          listShares: async () => [view()].filter(Boolean),
          markRead: async () => undefined,
          onChanged: (listener: (change: object) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          pauseLiveHost: async (_id: string, paused: boolean) => {
            share = { ...share, paused };
            tell();
            return view();
          },
          postMessage: async (_id: string, text: string) => {
            messages = [
              ...messages,
              { at, authorName: "Owner", fromOwner: true, id: text, text },
            ];
          },
          revokeInvite: async (_id: string, inviteId: string) => {
            calls.push(["revoke", inviteId]);
            invites = [];
          },
        },
        decisions: { list: async () => [] },
        files: { list: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "kitchen",
                name: "Kitchen",
                status: "active",
                updatedAt: at,
              },
            ],
            selectedProjectId: undefined,
          }),
        },
      },
    });
  });
  const calls = () =>
    page.evaluate(
      () => (window as unknown as { shareCalls: unknown[][] }).shareCalls,
    );

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();
  await page.getByRole("button", { name: "More actions for Kitchen" }).click();
  await page.getByRole("menuitem", { name: "Share" }).click();
  const dialog = page.getByRole("dialog", { name: "Share Kitchen" });

  // The owner's own upload is never shared unless they tick it themself.
  await expect(dialog.getByLabel("Quotes")).toBeChecked();
  await expect(dialog.getByLabel("Budget sheet")).toBeChecked();
  await expect(dialog.getByLabel("Bank letter.pdf")).not.toBeChecked();
  await expect(dialog.getByLabel(/Also share new chats/u)).not.toBeChecked();

  // Keeping a chat back keeps back what was made in it.
  await dialog.getByLabel("My budget").uncheck();
  await expect(dialog.getByLabel(/Budget sheet/u)).not.toBeChecked();
  await expect(dialog.getByLabel(/Budget sheet/u)).toBeDisabled();
  expect(await calls(), "choosing alone shares nothing").toEqual([]);

  await dialog.getByLabel("They can").selectOption("editor");
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByLabel("Link to send")).toHaveValue(
    "https://teyrin.app/share/#link=abc&token=xyz",
  );
  const [[, chosen], [, invited]] = (await calls()) as [
    [string, { excluded: string[]; included: string[]; newItems: boolean }],
    [string, { expiresInHours: number; role: string }],
  ];
  expect(chosen.excluded).toEqual(["chat-b"]);
  expect(chosen.included).not.toContain("file-c");
  expect(chosen.newItems).toBe(false);
  expect(invited).toMatchObject({ expiresInHours: 168, role: "editor" });
  await expect(dialog.getByText("Sam (here)")).toBeVisible();

  // Now it is shared, a choice applies at once. One that fails is put back.
  await dialog.getByLabel("Quotes").uncheck();
  await expect.poll(async () => (await calls()).length).toBe(3);
  await dialog.getByLabel("Colours").click();
  await expect(dialog.getByRole("alert")).toHaveText("The disk is full.");
  await expect(dialog.getByLabel("Colours")).toBeChecked();

  await page.evaluate(() =>
    (
      window as unknown as { writeAsGuest: (text: string) => void }
    ).writeAsGuest("Which oven?"),
  );
  await expect(dialog.getByText("Which oven?")).toBeVisible();
  await dialog.getByLabel("Write to everybody invited").fill("The black one");
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(dialog.getByText("The black one")).toBeVisible();

  await dialog.getByRole("button", { name: "Pause" }).click();
  await expect(dialog.getByRole("status")).toContainText("Paused");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Kitchen" }),
  ).toContainText("Sharing paused");

  await page.getByRole("button", { name: "More actions for Kitchen" }).click();
  await page.getByRole("menuitem", { name: "Share" }).click();
  await dialog.getByRole("button", { name: "End link" }).click();
  await expect(dialog.getByText("Links in use")).toBeHidden();
  await dialog.getByRole("button", { name: "Stop sharing…" }).click();
  await dialog
    .getByRole("button", { exact: true, name: "Stop sharing" })
    .click();
  await expect(dialog).toBeHidden();
  expect((await calls()).slice(-2)).toEqual([["revoke", "invite-1"], ["end"]]);
});

test("an empty Projects page has one clear button, which makes a project", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        decisions: { list: async () => [] },
        files: { list: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects: [],
            selectedProjectId: undefined,
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();

  await expect(
    page.getByRole("heading", { name: "Make your first project" }),
  ).toBeVisible();
  const start = page.locator("main").getByRole("button", {
    name: "New project",
  });
  await expect(start).toHaveCount(1);
  await start.click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await expect(dialog.getByLabel("New project name")).toBeVisible();
  await expect(
    dialog.getByLabel("Instructions for the new project"),
  ).toBeVisible();
});

test("a project keeps its folder, and opening it shows the code", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const projectId = "proj-working-folder";
    const workspace = {
      id: "ws_0123456789ab",
      projectId,
      name: "Reports",
      checkpoints: [],
      source: {
        kind: "folder",
        hostPath: "/tmp/cowork-fixture/Reports",
        label: "Reports",
      },
    };
    let selected = false;
    let onChanged: (() => void) | undefined;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects: [
              { id: projectId, name: "Quarterly reports", status: "active" },
            ],
            selectedProjectId: projectId,
          }),
        },
        code: {
          state: async () =>
            selected
              ? { workspaces: [workspace], activeWorkspaceId: workspace.id }
              : { workspaces: [] },
          branches: async (id: string) => {
            if (id !== workspace.id) throw new Error("Wrong workspace");
            return { current: "report-layout", branches: [] };
          },
          onChanged: (listener: () => void) => {
            onChanged = listener;
            return () => undefined;
          },
          select: async () => ({
            workspaces: [workspace],
            activeWorkspaceId: workspace.id,
          }),
          openFolder: async (id: string) => {
            if (id !== projectId) throw new Error("Wrong project");
            selected = true;
            onChanged?.();
            return workspace;
          },
        },
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();
  await page.locator(".project-card__open").first().click();
  const folders = page.getByTestId("project-folders");
  await folders.getByRole("button", { name: "Add folder" }).click();
  const folder = folders.getByTestId("project-folder");
  await expect(folder).toContainText("Reports");
  await folder.getByTitle("Open Reports").click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Reports" }),
  ).toBeVisible();
  const sections = page.getByRole("tablist", { name: "Folder sections" });
  await expect(sections.getByRole("tab")).toHaveText([
    "Changes",
    "Terminal",
    "History",
  ]);
  await expect(page.locator(".folder-bar")).toContainText("report-layout");
  // Back goes to the project it belongs to.
  await page
    .locator("main")
    .getByRole("button", { exact: true, name: "Quarterly reports" })
    .click();
  await page.getByRole("button", { name: "New chat" }).last().click();
  const projectFileAccess = page.getByLabel("Project file access");
  await expect(
    projectFileAccess.getByTestId("composer-project-chip"),
  ).toContainText("Quarterly reports");
  await expect(
    projectFileAccess.getByRole("button", { name: /Folder: Reports/u }),
  ).toBeVisible();
  await expect(page.getByLabel("Active folder")).toContainText("report-layout");
});

test("W10 Skills Studio shows friendly variable names and tucks secondary actions under More menu", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        skills: {
          list: async () => [
            {
              body: "Prepare weekly notes for {{project_name}} covering {{release_window}}.",
              category: "Writing",
              customized: false,
              description:
                "Summarise {{project_name}} changes for {{release_window}}.",
              inputs: [
                {
                  key: "project_name",
                  label: "Project name",
                  required: true,
                },
                {
                  key: "release_window",
                  label: "Release window",
                  required: false,
                },
              ],
              mode: "ask",
              name: "weekly-release-notes",
              readOnly: false,
              slashCommand: "/weekly-release-notes",
              source: "custom",
              title: "Weekly Release Notes",
            },
          ],
        },
      },
    });
  });

  await page.goto("/");
  await expect(
    page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Automations" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Skills" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Skills" }).click();

  const card = page.locator("article.skill-card").first();
  await expect(card).toBeVisible();
  // Friendly input labels shown, no raw {{...}} placeholder syntax exposed
  await expect(card).toContainText("Inputs: Project name · Release window");
  await expect(card).not.toContainText("{{project_name}}");
  await expect(card).not.toContainText("{{release_window}}");

  // Primary CTA visible; Edit/Duplicate/Delete tucked into More menu
  await expect(card.getByRole("button", { name: "Use in chat" })).toBeVisible();
  await expect(card.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);

  await card
    .getByRole("button", { name: "More actions for Weekly Release Notes" })
    .click();
  const actionsMenu = card.getByRole("menu", {
    name: "Actions for Weekly Release Notes",
  });
  await expect(actionsMenu).toBeVisible();
  await expect(
    actionsMenu.getByRole("menuitem", { name: "Edit" }),
  ).toBeVisible();
  await expect(
    actionsMenu.getByRole("menuitem", { name: "Duplicate" }),
  ).toBeVisible();
  await expect(
    actionsMenu.getByRole("menuitem", { name: "Delete" }),
  ).toBeVisible();
});

test("what Teyrin noticed comes first on Automations, and what it watches is folded below", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        github: {
          status: async () => ({ connected: false }),
        },
        google: {
          status: async () => ({ connected: false }),
        },
        microsoft: {
          status: async () => ({ connected: false }),
        },
        personalCalendar: {
          list: async () => [],
        },
        personalMail: {
          list: async () => [
            { email: "me@example.com", id: "m1", label: "Work" },
          ],
        },
        proactive: {
          getState: async () => ({
            activeItems: [
              {
                createdAt: "2026-12-01T15:30:00.000Z",
                id: "item-1",
                severity: "attention",
                source: "email",
                summary: "Client replied with updated launch dates.",
                title: "Launch date update from Acme",
              },
            ],
            config: {
              enabled: true,
              intervalMinutes: 30,
              monitors: {
                calendar: true,
                email: true,
                github: false,
                watchedUrls: [],
              },
              paused: false,
            },
            lastRun: {
              checkedSources: ["email"],
              completedAt: "2026-12-01T15:45:00.000Z",
              createdItemCount: 1,
              outcome: "ok",
              startedAt: "2026-12-01T15:44:50.000Z",
            },
            recentRuns: [],
            unreadCount: 1,
          }),
        },
        schedule: { list: async () => [] },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  const noticed = page.getByRole("region", { name: "Needs you" });
  await expect(noticed).toContainText("Launch date update from Acme");
  const watch = page.getByTestId("watch-settings");
  const noticedBox = (await noticed.boundingBox())!;
  const watchBox = (await watch.boundingBox())!;
  expect(noticedBox.y).toBeLessThan(watchBox.y);

  await expect(watch.getByRole("switch").first()).toBeHidden();
  await watch.locator("summary").first().click();
  await expect(watch.getByRole("switch").first()).toBeVisible();
});

test("a chat offers to add a folder when no code is open", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        code: {
          onChanged: () => () => undefined,
          openFolder: async () => null,
          openWorktree: async () => null,
          state: async () => ({
            activeWorkspaceId: null,
            workspaces: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await expect(
    page
      .getByLabel("Project file access")
      .getByRole("button", { name: /click to add a folder/u }),
  ).toContainText("Add folder");
});

test("chat and project reads recover after errors and General starts without the Code folder", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let loadFailed = true;
    let selectedProject = false;
    let onProjectChanged: (() => void) | undefined;
    const general = {
      id: "ws_general_1",
      name: "Teyrin fixture",
      checkpoints: [],
      source: {
        kind: "folder",
        hostPath: "/tmp/general-folder",
        label: "General",
      },
    };
    const project = {
      ...general,
      id: "ws_project_1",
      projectId: "project_reports",
      name: "Reports folder",
      source: {
        kind: "folder",
        hostPath: "/tmp/reports-folder",
        label: "Reports",
      },
    };
    const history = {
      id: "chat_history_fixture",
      messages: [],
      pinned: false,
      projectId: null,
      runs: [],
      title:
        "Prior conversation with a long title that needs the full sidebar width",
      updatedAt: "2026-12-03T20:00:00.000Z",
    };
    Object.assign(window, {
      restoreCatalogueReads: () => (loadFailed = false),
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => {
            if (loadFailed) throw new Error("Temporary history failure");
            return selectedProject ? [] : [history];
          },
          getConversation: async () => ({
            ...history,
            messages: [
              {
                id: "old_message",
                role: "user",
                content: "A saved message from before.",
              },
            ],
          }),
        },
        files: {
          list: async () => [
            {
              conversationId: history.id,
              createdAt: history.updatedAt,
              destination: "chat_only",
              displayName: "Historical attachment.txt",
              extractionStatus: "extracted",
              fileId: "file_old_fixture",
              mediaType: "text/plain",
              sizeBytes: 40,
              status: "ready",
              updatedAt: history.updatedAt,
            },
          ],
        },
        project: {
          getCatalogue: async () => {
            if (loadFailed) throw new Error("Temporary catalogue failure");
            return {
              projects: [
                {
                  id: project.projectId,
                  status: "active",
                  name: "Reports project",
                },
              ],
              revision: 1,
              selectedProjectId: selectedProject
                ? project.projectId
                : undefined,
            };
          },
          onChanged: (listener: () => void) => {
            onProjectChanged = listener;
            return () => undefined;
          },
          select: async () => {
            selectedProject = true;
            onProjectChanged?.();
          },
        },
        code: {
          state: async () => ({
            activeWorkspaceId: selectedProject ? project.id : general.id,
            workspaces: [general, project],
          }),
          onChanged: () => () => undefined,
        },
      },
    });
  });
  await page.goto("/");
  await expect(
    page.getByText("Chat history could not be loaded."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(page.getByText("Projects could not be loaded.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Make your first project" }),
  ).toHaveCount(0);
  await page.evaluate(() =>
    (
      window as unknown as { restoreCatalogueReads: () => void }
    ).restoreCatalogueReads(),
  );
  await page
    .getByRole("status")
    .filter({ hasText: "Projects could not be loaded." })
    .getByRole("button", { name: "Try again" })
    .click();
  await expect(
    page.locator(".project-card").getByText("Reports project", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("status")
    .filter({ hasText: "Chat history could not be loaded." })
    .getByRole("button", { name: "Retry" })
    .click();
  const title = page
    .getByRole("list", { name: "Conversations" })
    .getByRole("button", { name: /^Prior conversation/u });
  await expect(title).toBeVisible();
  // The list can move up under the pointer, which would show the row's buttons.
  await page.mouse.move(0, 0);
  const occupied = await title.evaluate((button) => {
    const label = button.querySelector(".sidebar__chat-title")!;
    return (
      label.getBoundingClientRect().width /
      button.parentElement!.getBoundingClientRect().width
    );
  });
  expect(occupied).toBeGreaterThan(0.88);
  await title.hover();
  await expect(
    page.getByRole("button", { name: /^More actions for Prior conversation/u }),
  ).toHaveCSS("pointer-events", "auto");
  await title.click();
  await expect(page.getByText("A saved message from before.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove Historical attachment.txt" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "What are we working on?" }),
  ).toBeVisible();
  await expect(page.getByText("Teyrin fixture", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("Historical attachment.txt", { exact: false }),
  ).toHaveCount(0);
});

test("Auto routes each request without changing the selected mode", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: { chatMode: string; intent: string }[] = [];
    let selected = false;
    const projectId = "project_auto_fixture";
    const workspace = {
      id: "ws_auto_fixture",
      projectId,
      name: "Fixture repository",
      checkpoints: [],
      source: {
        kind: "folder",
        hostPath: "/tmp/auto-fixture",
        label: "Fixture",
      },
    };
    Object.assign(window, {
      autoModeCalls: calls,
      selectAutoProject: () => {
        selected = true;
        onProjectChange?.();
      },
    });
    let onProjectChange: (() => void) | undefined;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          start: async (
            input: { chatMode: string; intent: string },
            onEvent: (event: unknown) => void,
          ) => {
            calls.push(input);
            const id = String(calls.length);
            const identity = {
              attemptId: `attempt-auto-${id}`,
              conversationId: `conv-auto-${id}`,
              requestId: `req-auto-${id}`,
              runId: `run-auto-${id}`,
              streamId: `stream-auto-${id}`,
              taskId: `task-auto-${id}`,
            };
            onEvent({ accepted: true, ...identity });
            onEvent({ ...identity, chatEvent: { type: "chat.completed" } });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
        project: {
          getCatalogue: async () => ({
            projects: [
              { id: projectId, name: "Auto fixture project", status: "active" },
            ],
            revision: 1,
            selectedProjectId: selected ? projectId : undefined,
          }),
          onChanged: (listener: () => void) => {
            onProjectChange = listener;
            return () => undefined;
          },
        },
        code: {
          state: async () =>
            selected
              ? { activeWorkspaceId: workspace.id, workspaces: [workspace] }
              : {
                  activeWorkspaceId: "ws_unscoped",
                  workspaces: [
                    {
                      ...workspace,
                      id: "ws_unscoped",
                      projectId: undefined,
                      name: "Unrelated folder",
                    },
                  ],
                },
          onChanged: () => () => undefined,
        },
      },
    });
  });
  await page.goto("/");
  const input = page.getByLabel("Message Teyrin");
  const send = page.getByRole("button", { name: "Send message" });
  const routeChip = page.locator("[data-active-mode='auto']");
  await expect(routeChip).toHaveText("Auto");
  await input.fill("Could you please plan how to fix src/total.mjs?");
  await expect(routeChip).toHaveText("Auto · Plan");
  await send.click();
  await expect(routeChip).toHaveText("Auto");
  await expect(page.getByText("Unrelated folder", { exact: true })).toHaveCount(
    0,
  );
  await page.evaluate(() =>
    (
      window as unknown as { selectAutoProject: () => void }
    ).selectAutoProject(),
  );
  await expect(
    page.getByText("Fixture repository", { exact: true }).first(),
  ).toBeVisible();

  for (const [prompt, preview] of [
    ["Review src/total.mjs for errors. No edits.", "Auto"],
    [
      "I want you to fix the bug in src/total.mjs. No edits outside that file. Do not change tests.",
      "Auto · Build",
    ],
    ["Create an Excel spreadsheet.", "Auto"],
    [
      "Orchestrate the update and verify the Git worktree.",
      "Auto · Orchestrate",
    ],
  ]) {
    await input.fill(prompt);
    await expect(routeChip).toHaveText(preview);
    await send.click();
    await expect(routeChip).toHaveText("Auto");
  }
  const calls = await page.evaluate(
    () =>
      (
        window as unknown as {
          autoModeCalls: { chatMode: string; intent: string }[];
        }
      ).autoModeCalls,
  );
  expect(calls.map((call) => call.chatMode)).toEqual([
    "auto",
    "auto",
    "auto",
    "auto",
    "auto",
  ]);
  expect(calls[0]?.intent).toBe("chat");
});

test("sidebar nests subprojects and independently expands their chats", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const projects = [
      {
        id: "child",
        name: "Fieldradar",
        parentProjectId: "parent",
        status: "active",
      },
      { id: "work", name: "Work", status: "active" },
      { id: "parent", name: "Development", status: "active" },
      {
        id: "other-child",
        name: "Alphalab",
        parentProjectId: "parent",
        status: "active",
      },
    ];
    const conversations = [
      {
        id: "child-chat",
        title: "Fieldradar chat",
        projectId: "child",
        updatedAt: new Date().toISOString(),
        pinned: false,
        messages: [],
        runs: [],
      },
      {
        id: "parent-chat",
        title: "Development chat",
        projectId: "parent",
        updatedAt: new Date().toISOString(),
        pinned: false,
        messages: [],
        runs: [],
      },
    ];
    Object.defineProperty(window, "teyrin", {
      value: {
        project: {
          getCatalogue: async () => ({ projects, revision: 1 }),
          select: async () => ({ projects, revision: 1 }),
        },
        chat: {
          listConversations: async () => conversations,
          getConversation: async (id: string) =>
            conversations.find((item) => item.id === id),
        },
      },
    });
  });
  await page.goto("/");
  const section = page.getByRole("region", { name: "Project chats" });
  const toggle = (name: string) =>
    section.getByRole("button", {
      name: new RegExp(`^(Show|Hide) what is in ${name}$`, "u"),
    });
  await expect(toggle("Development")).toHaveAttribute("aria-expanded", "false");
  await expect(section.getByText("Fieldradar", { exact: true })).toHaveCount(0);
  await toggle("Development").click();
  await expect(toggle("Fieldradar")).toBeVisible();
  await expect(section.getByText("Alphalab", { exact: true })).toBeVisible();
  // Its own chats say whose they are, so they are not taken for Alphalab's.
  const own = section.getByRole("button", { name: /^Chats in Development/u });
  const ownChat = section.getByRole("button", {
    name: "Development chat",
    exact: true,
  });
  await expect(own).toHaveAttribute("aria-expanded", "false");
  await expect(ownChat).toHaveCount(0);
  await own.click();
  await expect(ownChat).toBeVisible();
  await own.click();
  await expect(ownChat).toHaveCount(0);
  await toggle("Fieldradar").click();
  await expect(
    section.getByRole("button", { name: "Fieldradar chat", exact: true }),
  ).toBeVisible();
  await toggle("Development").click();
  await expect(toggle("Fieldradar")).toHaveCount(0);
  await toggle("Development").click();
  await expect(
    section.getByRole("button", { name: "Fieldradar chat", exact: true }),
  ).toBeVisible();
  await expect(
    section.getByRole("button", { name: "New chat in Alphalab" }),
  ).toBeVisible();
  // The name opens the project itself.
  await section
    .getByRole("button", { name: "Development", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Development" }),
  ).toBeVisible();
});

test("a project keeps its own chats, and New chat starts outside it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let selected: string | undefined = "proj-exit";
    let revision = 1;
    const projects = [
      { id: "proj-exit", name: "Garden planner", status: "active" },
    ];
    const conversations = [
      {
        id: "project-chat",
        title: "Planting dates",
        projectId: "proj-exit",
        updatedAt: new Date().toISOString(),
        pinned: false,
        messages: [],
        runs: [],
      },
      {
        id: "general-chat",
        title: "Weekend recipes",
        projectId: null,
        updatedAt: new Date().toISOString(),
        pinned: false,
        messages: [],
        runs: [],
      },
    ];
    const catalogue = () => ({
      projects,
      revision,
      selectedProjectId: selected,
    });
    Object.defineProperty(window, "teyrin", {
      value: {
        project: {
          getCatalogue: async () => catalogue(),
          select: async (input: { projectId: string }) => {
            selected = input.projectId;
            revision += 1;
            return catalogue();
          },
          selectRoot: async () => {
            selected = undefined;
            revision += 1;
            return catalogue();
          },
        },
        chat: {
          listConversations: async () => conversations,
          getConversation: async (id: string) =>
            conversations.find((item) => item.id === id),
        },
      },
    });
  });
  await page.goto("/");
  const chats = page.locator(".sidebar__chats");
  const projects = page.getByRole("region", { name: "Project chats" });
  // Each chat shows in one place: under its project, or in Recent chats.
  await expect(chats.getByText("Weekend recipes")).toBeVisible();
  await expect(chats.getByText("Planting dates")).toHaveCount(0);
  await projects
    .getByRole("button", { name: "Show what is in Garden planner" })
    .click();
  await expect(projects.getByText("Planting dates")).toBeVisible();

  const chip = page.getByTestId("composer-project-chip");
  await projects
    .getByRole("button", { name: "New chat in Garden planner" })
    .click();
  await expect(chip).toContainText("Garden planner");
  await page.getByRole("button", { exact: true, name: "New chat" }).click();
  await expect(chip).toHaveCount(0);
});

test("a project inside another one is found by opening that one, and every way there works", async ({
  page,
}) => {
  await page.addInitScript(() => {
    interface Item {
      id: string;
      name: string;
      parentProjectId?: string;
      status: string;
      updatedAt: string;
    }
    const item = (
      id: string,
      name: string,
      parentProjectId?: string,
    ): Item => ({
      id,
      name,
      ...(parentProjectId ? { parentProjectId } : {}),
      status: "active",
      updatedAt: "2026-12-20T10:00:00.000Z",
    });
    const projects = [
      item("dev", "Development"),
      item("ppc", "PPC Lab", "dev"),
      item("site", "Website", "dev"),
      item("garden", "Garden planner"),
      item("broken", "Broken project"),
    ];
    let folders = [
      { id: "ws-1", missing: false, name: "PPC folder", path: "/Users/o/PPC" },
      { id: "ws-2", missing: true, name: "Old test", path: "/private/tmp/old" },
    ];
    let revision = 1;
    let selected: string | undefined;
    const catalogue = () => ({
      projects: projects.map((entry) => ({ ...entry })),
      revision,
      ...(selected ? { selectedProjectId: selected } : {}),
    });
    const state = () => ({
      workspaces:
        selected === "ppc"
          ? folders.map(({ id, missing, name, path }) => ({
              createdAt: "2026-12-01T00:00:00.000Z",
              id,
              ...(missing ? { missing: true } : {}),
              mode: "direct",
              name,
              projectId: "ppc",
              source: { hostPath: path, kind: "folder" },
              status: "ready",
            }))
          : [],
    });
    const chats = Array.from({ length: 7 }, (_, index) => ({
      id: `conv_${index}`,
      messages: [],
      pinned: false,
      projectId: "ppc",
      runs: [],
      title: `Campaign ${index}`,
      updatedAt: `2026-12-1${index}T10:00:00.000Z`,
    }));
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async (id: string) =>
            chats.find((chat) => chat.id === id),
          listConversations: async () => chats,
        },
        code: {
          onChanged: () => () => undefined,
          parsedDiff: async () => [],
          remove: async (id: string) => {
            folders = folders.filter((folder) => folder.id !== id);
            return state();
          },
          state: async () => state(),
        },
        project: {
          archive: async () => {
            throw new Error("Archive should not have been asked for.");
          },
          getCatalogue: async () => catalogue(),
          move: async (input: {
            parentProjectId?: string;
            projectId: string;
          }) => {
            const found = projects.find(({ id }) => id === input.projectId)!;
            if (input.parentProjectId)
              found.parentProjectId = input.parentProjectId;
            else delete found.parentProjectId;
            revision += 1;
            return catalogue();
          },
          select: async (input: { projectId: string }) => {
            if (input.projectId === "broken") throw new Error("It is damaged.");
            selected = input.projectId;
            revision += 1;
            return catalogue();
          },
          selectRoot: async () => {
            selected = undefined;
            revision += 1;
            return catalogue();
          },
        },
      },
    });
  });
  await page.goto("/");
  const main = page.locator("main");
  const sidebar = page.getByRole("region", { name: "Project chats" });
  const cards = main.locator(".project-card");
  const heading = main.getByRole("heading", { level: 1 });
  const goToProjects = () =>
    page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Projects" })
      .click();

  // The list holds only what stands on its own; the rest is counted there.
  await goToProjects();
  await expect(cards).toHaveCount(3);
  await expect(main.getByText("PPC Lab")).toHaveCount(0);
  const development = cards.filter({ hasText: "Development" });
  await expect(development).toContainText("2 projects · 7 chats");

  // Opening it shows them, in the page and in the sidebar.
  await development.locator(".project-card__open").click();
  await expect(cards).toHaveCount(2);
  await expect(
    sidebar.getByRole("button", { exact: true, name: "PPC Lab" }),
  ).toBeVisible();
  await cards
    .filter({ hasText: "PPC Lab" })
    .locator(".project-card__open")
    .click();
  await expect(heading).toHaveText("PPC Lab");

  // A folder that is gone says so. Its menu shows without hovering.
  const rows = page.getByTestId("project-folder");
  await expect(rows).toHaveCount(2);
  const old = rows.filter({ hasText: "Old test" });
  await expect(old).toContainText("Not found");
  const menu = old.getByRole("button", { name: "More actions for Old test" });
  await page.mouse.move(0, 0);
  await expect(menu).toHaveCSS("opacity", "1");
  await menu.click();
  await expect(page.getByRole("menuitem")).toHaveCount(1);
  await page.getByRole("menuitem", { name: /^Remove from project/u }).click();
  await expect(rows).toHaveCount(1);

  // Back goes to where it was found, then to the list.
  await main.getByRole("button", { exact: true, name: "Development" }).click();
  await expect(heading).toHaveText("Development");

  // It cannot be archived with projects in it, and says why.
  await main
    .getByRole("button", { name: "More actions for Development" })
    .click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(main.getByRole("status")).toContainText(
    "Archive or move the projects inside this one first.",
  );
  await main.getByRole("button", { exact: true, name: "Projects" }).click();
  await expect(cards).toHaveCount(3);

  // Search finds one wherever it is, and says where.
  await main.getByRole("searchbox").fill("ppc");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("In Development");
  await main.getByRole("searchbox").fill("");

  // The sidebar goes straight there, and to all of its chats.
  await sidebar.getByRole("button", { exact: true, name: "PPC Lab" }).click();
  await expect(heading).toHaveText("PPC Lab");
  await sidebar.getByRole("button", { name: "All 7 chats" }).click();
  await expect(main.getByText("Campaign 0")).toBeVisible();

  // Moved out, it stands in the list.
  await main.getByRole("button", { name: "More actions for PPC Lab" }).click();
  await page.getByRole("menuitem", { name: "Move out or elsewhere" }).click();
  const dialog = page.getByRole("dialog", { name: "Move PPC Lab" });
  await dialog.getByLabel("Where it goes").selectOption("");
  await dialog.getByRole("button", { exact: true, name: "Move" }).click();
  await expect(dialog).toHaveCount(0);
  await main.getByRole("button", { exact: true, name: "Projects" }).click();
  await expect(cards).toHaveCount(4);

  // A project that will not open says so on this page too.
  await cards
    .filter({ hasText: "Broken project" })
    .locator(".project-card__open")
    .click();
  await expect(main.getByRole("status")).toContainText("It is damaged.");
  await main.getByRole("button", { name: "Dismiss" }).click();
  await expect(main.getByText("It is damaged.")).toHaveCount(0);
});
