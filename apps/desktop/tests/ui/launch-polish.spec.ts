import { expect, test, type Page } from "@playwright/test";

async function stubTeyrin(page: Page) {
  await page.addInitScript(() => {
    const opened: string[] = [];
    let selected = "p1";
    const profile = (
      id: string,
      provider: string,
      local: boolean,
      entry: Record<string, unknown>,
    ) => ({
      configured: true,
      endpoint: "",
      guidance: { capabilities: ["chat"], description: "", recommendedFor: "" },
      id,
      local,
      model: entry["id"],
      modelEntries: [entry],
      models: [entry["id"]],
      provider,
      requiresCredential: !local,
    });
    const project = (id: string, name: string, parentProjectId?: string) => ({
      createdAt: "2026-12-01T10:00:00.000Z",
      id,
      name,
      revision: 1,
      status: "active",
      updatedAt: "2026-12-01T10:00:00.000Z",
      ...(parentProjectId ? { parentProjectId } : {}),
    });
    Object.assign(window, {
      __opened: opened,
      teyrin: {
        about: {
          get: async () => ({ crashes: 2, version: "0.9.0" }),
          showCrashes: async () => opened.push("crashes"),
        },
        proactive: {
          getState: async () => ({
            activeItems: [],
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
              quietHoursEnabled: false,
              quietHoursEnd: "07:00",
              quietHoursStart: "22:00",
            },
            items: [],
            recentRuns: [],
            unreadCount: 0,
          }),
          onChanged: () => () => undefined,
        },
        project: {
          getCatalogue: async () => ({
            projects: [
              project("p1", "Booking site"),
              project("p2", "Payments", "p1"),
              project("p3", "House move"),
            ],
            revision: 1,
            selectedProjectId: selected,
          }),
          onChanged: () => () => undefined,
          select: async (input: { projectId: string }) => {
            opened.push(input.projectId);
            selected = input.projectId;
            return {};
          },
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [
              profile("anthropic", "Anthropic", false, {
                id: "claude-sonnet",
                label: "claude-sonnet",
                price: { input: 3, output: 15 },
                tier: "strong",
              }),
              profile("ollama", "Ollama", true, {
                id: "qwen3:8b",
                label: "qwen3:8b",
                tier: "fast",
              }),
            ],
            provider: "Anthropic",
            researchConfigured: false,
          }),
        },
      },
    });
  });
  await page.goto("/");
}

const opened = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __opened: readonly string[] }).__opened,
  );

test("the model picker shows speed, cost and where each model runs", async ({
  page,
}) => {
  await stubTeyrin(page);
  const route = page.getByLabel("Model route");
  await route.click();
  const list = page.getByRole("listbox", { name: "Models" });
  const paid = list.getByRole("option", { name: /claude-sonnet/ });
  await expect(paid).toContainText("$3 in, $15 out per 1M tokens");
  await expect(paid).toContainText("Sent to Anthropic");
  const local = list.getByRole("option", { name: /qwen3/ });
  await expect(local).toContainText("Free");
  await expect(local).toContainText("Stays on this computer");

  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await route.click();
  // Clicking elsewhere closes it too.
  await expect(list).toBeVisible();
  await page.mouse.click(1_200, 760);
  await expect(list).toBeHidden();

  await route.click();
  await page.getByLabel("Search models").fill("qwen");
  await page.keyboard.press("Enter");
  await expect(list).toBeHidden();
  await expect(route).toContainText("qwen3:8b");
});

test("free models have their own section, with a word about privacy", async ({
  page,
}) => {
  await stubTeyrin(page);
  await page.addInitScript(() => {
    const { provider } = (
      window as unknown as {
        teyrin: { provider: { getState: () => Promise<unknown> } };
      }
    ).teyrin;
    const getState = provider.getState;
    provider.getState = async () => {
      const state = (await getState()) as { profiles: object[] };
      const models = [
        "vendor/paid",
        "z-ai/glm-5.3:free",
        "openrouter/free",
        "openrouter/auto",
      ];
      const label = (id: string) =>
        id === "openrouter/auto"
          ? "OpenRouter Auto"
          : id === "openrouter/free"
            ? "OpenRouter Free"
            : id;
      const router = {
        ...state.profiles[0],
        id: "openrouter",
        model: models[0],
        modelEntries: models.map((id) => ({
          id,
          label: label(id),
          ...(id === "vendor/paid" ? { price: { input: 1, output: 2 } } : {}),
          tier: "strong",
        })),
        models,
        provider: "OpenRouter",
      };
      return { ...state, profiles: [...state.profiles, router] };
    };
  });
  await page.reload();
  const route = page.getByLabel("Model route");
  await route.click();
  const list = page.getByRole("listbox", { name: "Models" });
  const free = list.getByRole("button", { name: "Free 2 models" });
  await expect(free).toHaveAttribute("aria-expanded", "false");
  // It comes before every service.
  await expect(list.locator(".model-search__provider").first()).toContainText(
    "Free",
  );
  await free.click();
  await expect(list).toContainText("may keep or train on what you type");
  const glm = list.getByRole("option", { name: /glm-5\.3:free/ });
  await expect(glm).toContainText("Free");
  await expect(glm).toContainText("may keep what you type");

  // OpenRouter's own routers lead its list.
  await list.getByRole("button", { name: "OpenRouter 4 models" }).click();
  await expect(
    list.getByRole("option", { name: /OpenRouter Auto/ }),
  ).toContainText("Picks a model for each message");
  await expect(glm).toHaveCount(2);

  // A search shows each one once.
  await page.getByLabel("Search models").fill("free");
  await expect(glm).toHaveCount(1);
  await glm.click();
  await expect(route).toContainText("glm-5.3:free");
});

test("models are grouped by service, and each group opens and closes", async ({
  page,
}) => {
  await stubTeyrin(page);
  await page.addInitScript(() => {
    const { provider } = (
      window as unknown as {
        teyrin: { provider: { getState: () => Promise<unknown> } };
      }
    ).teyrin;
    const getState = provider.getState;
    provider.getState = async () => {
      const state = (await getState()) as { profiles: object[] };
      const models = Array.from({ length: 60 }, (_, at) => `router-${at}`);
      const router = {
        ...state.profiles[0],
        id: "openrouter",
        model: models[0],
        modelEntries: models.map((id) => ({ id, label: id, tier: "fast" })),
        models,
        provider: "OpenRouter",
      };
      return { ...state, profiles: [...state.profiles, router] };
    };
  });
  await page.reload();
  const route = page.getByLabel("Model route");
  await route.click();
  const list = page.getByRole("listbox", { name: "Models" });
  const router = list.getByRole("button", { name: "OpenRouter 60 models" });
  await expect(router).toHaveAttribute("aria-expanded", "false");
  const later = list.getByRole("option", { name: /^router-30 / });
  await expect(later).toHaveCount(0);

  await router.click();
  await expect(router).toHaveAttribute("aria-expanded", "true");
  await expect(later).toBeVisible();
  const last = list.getByRole("option", { name: /^router-59 / });
  await expect(last).toHaveCount(0);
  await list.getByRole("button", { name: "Show 20 more" }).click();
  await expect(last).toHaveCount(1);

  // A favourite moves up without leaving its service.
  await list.getByRole("button", { name: "Favourite router-30" }).click();
  await expect(later).toHaveCount(2);

  // The open group and the favourite are there next time.
  await page.keyboard.press("Escape");
  await route.click();
  await expect(router).toHaveAttribute("aria-expanded", "true");
  await router.click();
  await expect(later).toHaveCount(1);

  // A search looks inside closed services and shows each match once.
  const search = page.getByLabel("Search models");
  await search.fill("router-3");
  await expect(later).toHaveCount(1);
  await expect(list.getByRole("option", { name: /^router-31 / })).toHaveCount(
    1,
  );
  await search.fill("");

  // By keyboard alone: down to the service, open it, choose from it.
  // The list scrolls under the mouse on the way, which must not move the choice.
  while ((await router.getAttribute("data-selected")) !== "true") {
    await page.keyboard.press("ArrowDown");
  }
  await page.waitForTimeout(150);
  await expect(router).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Enter");
  await expect(router).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(list).toBeHidden();
  await expect(route).toContainText("router-0");

  // The mouse still picks a row when it moves.
  await route.click();
  await list.getByRole("option", { name: /^Balanced / }).hover();
  await expect(
    list.getByRole("option", { name: /^Balanced / }),
  ).toHaveAttribute("data-selected", "true");
});

test("a project opens by its name, wherever on the row you click", async ({
  page,
}) => {
  await stubTeyrin(page);
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();
  const rows = page.locator(".project-card");
  // A project inside another is counted there, and listed on opening it.
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("1 project");
  await expect(page.locator("main").getByText("Payments")).toHaveCount(0);
  // Anywhere on the row will do.
  const box = (await rows.nth(1).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => opened(page)).toContain("p3");
});

test("Automations keeps what it watches folded away until it is wanted", async ({
  page,
}) => {
  await stubTeyrin(page);
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Automations", level: 1 }),
  ).toBeVisible();
  const watch = page.getByTestId("watch-settings");
  await expect(watch.getByRole("switch").first()).toBeHidden();
  await watch.locator("summary").first().click();
  await expect(watch.getByRole("switch").first()).toBeVisible();
});

test("About shows the version and any crash records", async ({ page }) => {
  await stubTeyrin(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About" }).click();
  await expect(
    page.getByRole("heading", { name: "Teyrin 0.9.0" }),
  ).toBeVisible();
  await expect(page.getByText("sends no crash reports")).toBeVisible();
  await page.getByRole("button", { name: "Show crash records (2)" }).click();
  await expect.poll(() => opened(page)).toContain("crashes");
});

test("a released copy says when a new version is ready, and leads to it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as unknown as { teyrin: unknown }).teyrin = {
      appUpdate: {
        chooseFolder: async () => ({ cancelled: true }),
        install: async () => ({ installing: true }),
        ready: async () => ({ version: "1.0.1" }),
        status: async () => ({
          candidate: { commit: "abcdef123456", version: "1.0.1" },
          folderChosen: false,
          message: "Teyrin 1.0.1 is ready to install.",
          schemaVersion: 1,
          source: "release",
          state: "available",
        }),
      },
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Later" }).click();
  await page.getByRole("button", { name: "Update to Teyrin 1.0.1" }).click();
  await expect(page.getByRole("tab", { name: "About" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    page.getByText("Teyrin 1.0.1 is ready to install."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Install update & restart" }),
  ).toBeEnabled();
  await expect(page.getByText(/builds folder/u)).toHaveCount(0);
});

test("a version released while Teyrin is open is offered when the window is used again", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-24T21:00:00Z") });
  await stubTeyrin(page);
  await page.addInitScript(() => {
    const state = { installs: 0, version: null as string | null };
    Object.assign(window, { __update: state });
    Object.assign((window as unknown as { teyrin: object }).teyrin, {
      appUpdate: {
        install: async () => {
          state.installs += 1;
          return { installing: true };
        },
        ready: async () => (state.version ? { version: state.version } : null),
        status: async () => ({
          folderChosen: false,
          message: "",
          schemaVersion: 1,
          source: "release",
          state: "available",
        }),
      },
    });
  });
  await page.goto("/");
  await expect(page.locator(".sidebar__settings")).toBeVisible();
  const notice = page.getByRole("status", { name: "Update ready" });
  await expect(notice).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __update: { version: string } }).__update.version =
      "0.10.3";
  });
  // Asleep for two hours, so no timer ran.
  await page.clock.setSystemTime(new Date("2026-12-24T23:10:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toContainText("Teyrin 0.10.3 is ready");
  await notice.getByRole("button", { name: "Update now" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __update: { installs: number } }).__update
            .installs,
      ),
    )
    .toBe(1);
  if (process.env["TEYRIN_SHOTS"])
    await page.screenshot({
      path: `${process.env["TEYRIN_SHOTS"]}/update.png`,
    });
});

test("a copy from the Microsoft Store leaves updates to the Store", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: string[] = [];
    Object.assign(window, { __storeCalls: calls });
    (window as unknown as { teyrin: unknown }).teyrin = {
      appUpdate: {
        chooseFolder: async () => ({ cancelled: true }),
        install: async () => {
          calls.push("store");
          return { opened: true };
        },
        ready: async () => null,
        status: async () => ({
          current: {
            builtAt: "2026-12-25T13:32:09.487Z",
            commit: "abcdef123456",
            version: "0.10.8",
          },
          folderChosen: false,
          message: "The Microsoft Store keeps Teyrin up to date.",
          schemaVersion: 1,
          source: "store",
          state: "up_to_date",
        }),
      },
    };
  });
  await page.goto("/");
  await page.locator(".sidebar__settings").click();
  await page.getByRole("tab", { name: "About" }).click();
  const card = page.locator('section[aria-labelledby="app-update-heading"]');
  await expect(card).toContainText("The Microsoft Store keeps Teyrin");
  await expect(
    card.getByRole("button", { name: "Check for updates" }),
  ).toHaveCount(0);
  await card.getByRole("button", { name: "Open the Microsoft Store" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __storeCalls: string[] }).__storeCalls,
      ),
    )
    .toEqual(["store"]);
});

test("favouriting a model pins it under Favourites in the chat picker, and Find in chat steps through matching messages", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const saved = {
      id: "conv-find-1",
      messages: [
        { content: "First message with alpha", role: "user" },
        {
          content: "Assistant reply mentioning alpha again",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "Alpha search chat",
      updatedAt: "2026-12-26T19:00:00.000Z",
    };
    (window as unknown as Record<string, unknown>).__seedFindChat = saved;
  });
  await stubTeyrin(page);
  await page.evaluate(() => {
    const saved = (window as unknown as Record<string, unknown>).__seedFindChat;
    const teyrin = (window as unknown as { teyrin: Record<string, unknown> })
      .teyrin;
    teyrin.chat = {
      getConversation: async () => saved,
      listConversations: async () => [saved],
    };
  });
  await page.reload();
  await page.evaluate(() => {
    const saved = (window as unknown as Record<string, unknown>).__seedFindChat;
    const teyrin = (window as unknown as { teyrin: Record<string, unknown> })
      .teyrin;
    teyrin.chat = {
      getConversation: async () => saved,
      listConversations: async () => [saved],
    };
  });

  // 1. Favourite qwen3:8b in the chat model picker -> jumps into Favourites right below Auto!
  const route = page.locator("[data-model-picker]");
  await route.click();
  const favBtn = page.getByRole("button", { name: /Favourite qwen3:8b/u });
  await favBtn.click();
  const list = page.getByRole("listbox", { name: "Models" });
  await expect(list).toContainText("Favourites");
  // Close and reopen -> favourite persists!
  await page.keyboard.press("Escape");
  await route.click();
  await expect(list.locator(".model-search__section").nth(1)).toHaveText(
    "Favourites",
  );
  await page.keyboard.press("Escape");

  // 2. Open the seeded chat via initScript and verify Find in chat (button + live count + Next/Prev + Escape)
  await page.addInitScript(() => {
    const saved = {
      id: "conv-find-1",
      messages: [
        { content: "First message with alpha", role: "user" },
        {
          content: "Assistant reply mentioning alpha again",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "Alpha search chat",
      updatedAt: "2026-12-26T19:00:00.000Z",
    };
    const teyrin = (window as unknown as { teyrin?: Record<string, unknown> })
      .teyrin;
    if (teyrin) {
      teyrin.chat = {
        getConversation: async () => saved,
        listConversations: async () => [saved],
      };
    }
  });
  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Alpha search chat" })
    .click();
  await expect(page.getByTestId("chat-header-find-btn")).toBeVisible();
  await page.getByTestId("chat-header-find-btn").click();
  const findBar = page.getByTestId("chat-find-bar");
  await expect(findBar).toBeVisible();
  await findBar.getByLabel("Search in chat").fill("alpha");
  await expect(page.getByTestId("chat-find-count")).toHaveText("1 of 2");
  await findBar.getByRole("button", { name: "Next match" }).click();
  await expect(page.getByTestId("chat-find-count")).toHaveText("2 of 2");
  await findBar.getByRole("button", { name: "Previous match" }).click();
  await expect(page.getByTestId("chat-find-count")).toHaveText("1 of 2");
  await page.keyboard.press("Escape");
  await expect(findBar).toBeHidden();
});

test("0.10.13 Issue 9: pressing Escape while Find in chat is open closes Find without stopping a streaming reply", async ({
  page,
}) => {
  await stubTeyrin(page);
  await page.addInitScript(() => {
    (window as unknown as { __stopCalls?: number }).__stopCalls = 0;
    const saved = {
      id: "conv_find_escape_stream",
      messages: [
        {
          content: "Please check the alpha report while I search.",
          role: "user",
        },
        {
          content: "Alpha details are ready.",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "Streaming find chat",
      updatedAt: "2026-12-26T20:00:02.000Z",
    };
    const teyrin = (window as unknown as { teyrin?: Record<string, unknown> })
      .teyrin;
    if (teyrin) {
      teyrin.chat = {
        getConversation: async () => saved,
        listConversations: async () => [saved],
        // Keep the stream open so Escape would cancel it if Find did not stop propagation.
        start: async () => ({
          dispose: () => undefined,
          identity: {
            attemptId: "att_live_1",
            conversationId: saved.id,
            runId: "run_live_1",
            streamId: "stream_live_1",
          },
          stop: async () => {
            (window as unknown as { __stopCalls: number }).__stopCalls += 1;
            return true;
          },
        }),
      };
    }
  });
  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Streaming find chat" })
    .click();
  // Trigger a live streaming turn (never finishes on its own).
  const composer = page.getByLabel("Message Teyrin");
  await composer.fill("Keep streaming");
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();

  // Open Find in chat, type a query, then press Escape -> Find closes AND Stop stays visible (stream NOT cancelled)!
  await page.getByTestId("chat-header-find-btn").click();
  const findBar = page.getByTestId("chat-find-bar");
  await expect(findBar).toBeVisible();
  await findBar.getByLabel("Search in chat").fill("alpha");
  await page.keyboard.press("Escape");
  await expect(findBar).toBeHidden();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  const stopCalls = await page.evaluate(
    () => (window as unknown as { __stopCalls?: number }).__stopCalls ?? 0,
  );
  expect(stopCalls).toBe(0);
});
