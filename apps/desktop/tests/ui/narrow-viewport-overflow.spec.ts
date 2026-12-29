import { expect, test } from "@playwright/test";

const TINY_SVG_A =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#2c4a3e"/><text x="50%" y="50%" fill="#ffffff" font-size="36" text-anchor="middle">Gibside Avenue</text></svg>',
  );
const TINY_SVG_B =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#3a5a78"/><text x="50%" y="50%" fill="#ffffff" font-size="36" text-anchor="middle">Gibside Chapel</text></svg>',
  );

test("360x800 narrow phone-width viewport renders 2-column & 4-column prose tables, grouped domain citation pills, weather cards, and gallery collages with zero horizontal document overflow and zero raw [[source:ID]] or raw JSON", async ({
  page,
}) => {
  await page.route("https://upload.wikimedia.org/**", async (route) => {
    const url = route.request().url();
    const body = url.includes("chapel")
      ? decodeURIComponent(TINY_SVG_B.split(",")[1]!)
      : decodeURIComponent(TINY_SVG_A.split(",")[1]!);
    await route.fulfill({
      body,
      contentType: "image/svg+xml",
      status: 200,
    });
  });

  await page.addInitScript(() => {
    const weatherPayload = {
      bestWindow: "Best window: 10am–1pm",
      dateLabel: "Tomorrow · Wed 30 Dec",
      hourly: [
        { icon: "cloud", rainPct: 15, tempC: 5, time: "09:00", windKmh: 14 },
        {
          icon: "partly_cloudy",
          rainPct: 10,
          tempC: 6,
          time: "10:00",
          windKmh: 15,
        },
        { icon: "cloud", rainPct: 18, tempC: 7, time: "11:00", windKmh: 16 },
        { icon: "rain", rainPct: 40, tempC: 7, time: "12:00", windKmh: 18 },
        { icon: "rain", rainPct: 65, tempC: 6, time: "13:00", windKmh: 21 },
        { icon: "rain", rainPct: 75, tempC: 6, time: "14:00", windKmh: 24 },
      ],
      location: "Gibside (near Rowlands Gill)",
      schemaVersion: 1,
      summary: "Light drizzle · up to 75% rain chance",
      tempRangeC: "4–7°C",
      windSummary: "Wind 14–24 km/h · feels like 2–5°C",
    };

    const galleryPayload = {
      images: [
        {
          alt: "Gibside Liberty Avenue",
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: "Gibside",
          sourceUrl: "https://en.wikipedia.org/wiki/Gibside",
          url: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/11/Gibside_avenue_1.jpg/400px-Gibside_avenue_1.jpg",
        },
        {
          alt: "Gibside Palladian Chapel",
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: "Gibside",
          sourceUrl: "https://en.wikipedia.org/wiki/Gibside",
          url: "https://upload.wikimedia.org/wikipedia/commons/thumb/2/22/Gibside_chapel_2.jpg/400px-Gibside_chapel_2.jpg",
        },
        {
          alt: "Gibside Walled Garden",
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: "Gibside",
          sourceUrl: "https://en.wikipedia.org/wiki/Gibside",
          url: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/33/Gibside_garden_3.jpg/400px-Gibside_garden_3.jpg",
        },
        {
          alt: "Gibside Stables Courtyard",
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: "Gibside",
          sourceUrl: "https://en.wikipedia.org/wiki/Gibside",
          url: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/44/Gibside_stables_4.jpg/400px-Gibside_stables_4.jpg",
        },
        {
          alt: "Gibside Derwent View",
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: "Gibside",
          sourceUrl:
            "https://en.wikipedia.org/wikipedia/commons/thumb/5/55/Gibside_derwent_5.jpg/400px-Gibside_derwent_5.jpg",
        },
      ],
      schemaVersion: 1,
      title: "Gibside",
    };

    const assistantReply = [
      "Gibside is worth doing before lunch while rain stays light, with dogs kept on short leads across the woodland trails [[source:web_nt_1]] [[source:ID]] [[source:unverified_ghost]].",
      "",
      "```teyrin-weather",
      JSON.stringify(weatherPayload),
      "```",
      "",
      "```teyrin-gallery",
      JSON.stringify(galleryPayload),
      "```",
      "",
      "| Choose Neon for | Why |",
      "| --- | --- |",
      "| End-to-end engineering | Google highlights fast end-to-end task completion across software engineering and knowledge work. [[source:web_google_1]] [[source:web_google_2]] |",
      "| Long-context repositories | Google lists a unified 1,048,576-token input/output limit for repository-scale reasoning. [[source:web_google_2]] [[source:ID]] |",
      "",
      "| Venue | Dogs Policy | Wet-Weather Fallback | Typical Ticket |",
      "| --- | --- | --- | --- |",
      "| Gibside | Short leads on woodland paths; assistance dogs only inside Stables Café | Covered courtyard shelter & Orangery arches | £13.00 adult |",
      "| Beamish | Dogs on leads welcome across outdoor town & colliery village | Tramway shelters & covered coal yard | £25.00 unlimited pass |",
    ].join("\n");

    const conv = {
      id: "conv-narrow-360",
      messages: [
        {
          content: "Compare Neon and check Gibside tomorrow in rain",
          id: "m-u-narrow",
          role: "user",
        },
        {
          content: assistantReply,
          id: "m-a-narrow",
          role: "assistant",
          runId: "run-narrow-1",
        },
      ],
      pinned: false,
      runs: [
        {
          assistantMessageId: "m-a-narrow",
          attemptId: "att-narrow-1",
          citations: [
            {
              checksum: "sha_nt_1",
              classification: "public",
              locator:
                "https://www.nationaltrust.org.uk/visit/north-east/gibside",
              sourceId: "web_nt_1",
              title: "Gibside | National Trust",
              versionId: "web_nt_1.v1",
            },
            {
              checksum: "sha_g_1",
              classification: "public",
              locator: "https://blog.google/technology/ai/gemini-neon-overview",
              sourceId: "web_google_1",
              title: "Gemini Neon Overview",
              versionId: "web_google_1.v1",
            },
            {
              checksum: "sha_g_2",
              classification: "public",
              locator:
                "https://ai.google.dev/gemini-api/docs/models/gemini-neon",
              sourceId: "web_google_2",
              title: "Gemini Neon Specs",
              versionId: "web_google_2.v1",
            },
          ],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-narrow-1",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "m-u-narrow",
        },
      ],
      title: "Narrow 360 check",
      updatedAt: "2026-12-29T16:30:00.000Z",
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => conv,
          listConversations: async () => [conv],
        },
      },
    });
  });

  await page.setViewportSize({ height: 800, width: 1024 });
  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Narrow 360 check" })
    .click();

  // Resize down to strict 360x800 phone viewport:
  await page.setViewportSize({ height: 800, width: 360 });

  // Even before collapsing sidebar at 360x800, document horizontal overflow must be 0:
  const overflowWithSidebarOpen = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflowWithSidebarOpen).toBeLessThanOrEqual(1);

  // Collapse sidebar so the chat stream itself renders in the narrow 360px phone layout:
  const collapseBtn = page.getByRole("button", { name: "Collapse sidebar" });
  if (await collapseBtn.isVisible()) {
    await collapseBtn.click();
  }

  await expect(page.locator(".weather-card")).toBeVisible();
  await expect(page.locator(".gallery-card")).toBeVisible();
  await expect(page.locator(".md-table-wrap")).toHaveCount(2);

  // 1. Zero horizontal document overflow in both light & dark themes at 360x800:
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(
      docOverflow,
      `Document horizontal overflow at 360x800 (${scheme})`,
    ).toBeLessThanOrEqual(1);
  }

  // 2. Zero raw [[source:ID]], unverified tags, or raw teyrin-weather / teyrin-gallery JSON in visible text:
  const chatVisibleText = await page.locator(".chat-scroll").innerText();
  expect(chatVisibleText).not.toContain("[[source:");
  expect(chatVisibleText).not.toContain("unverified_ghost");
  expect(chatVisibleText).not.toContain('"schemaVersion"');
  expect(chatVisibleText).not.toContain("teyrin-weather");
  expect(chatVisibleText).not.toContain("teyrin-gallery");
  expect(chatVisibleText).toContain("1,048,576-token");
  expect(chatVisibleText).toContain("Choose Neon for");

  // 3. Grouped domain citation pills stay strictly within cell/viewport bounds:
  const chips = page.locator(".md-cite-chip");
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toContainText("nationaltrust.org.uk");
  await expect(chips.nth(1)).toContainText("blog.google");
  await expect(chips.nth(1)).toContainText("+1");

  const boundsCheck = await page.evaluate(() => {
    const vw = window.innerWidth;
    const wrappers = [...document.querySelectorAll(".md-table-wrap")];
    const weather = document.querySelector(".weather-card");
    const gallery = document.querySelector(".gallery-card");
    const chipEls = [...document.querySelectorAll(".md-cite-chip")];
    return {
      chipsInsideViewport: chipEls.every(
        (el) => el.getBoundingClientRect().right <= vw + 1,
      ),
      galleryRight: gallery?.getBoundingClientRect().right ?? 0,
      tableWrapsInsideViewport: wrappers.every(
        (el) => el.getBoundingClientRect().right <= vw + 1,
      ),
      vw,
      weatherRight: weather?.getBoundingClientRect().right ?? 0,
    };
  });
  expect(boundsCheck.vw).toBe(360);
  expect(boundsCheck.tableWrapsInsideViewport).toBe(true);
  expect(boundsCheck.chipsInsideViewport).toBe(true);
  expect(boundsCheck.weatherRight).toBeLessThanOrEqual(361);
  expect(boundsCheck.galleryRight).toBeLessThanOrEqual(361);

  // 4. Expanding & collapsing the 5-photo bento gallery at 360x800 still keeps 0 document overflow:
  await page.getByTestId("gallery-overflow-btn").click();
  await expect(page.getByTestId("gallery-extra-grid")).toBeVisible();
  const expandedOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(expandedOverflow).toBeLessThanOrEqual(1);
  await page.getByTestId("gallery-collapse-btn").click();
});

test("Settings > Models > Web search lists Brave Search #1 and invokes provider.configureResearchBrave()", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: string[] = [];
    (window as unknown as { __researchCalls: string[] }).__researchCalls =
      calls;
    let braveConfigured = false;
    const makeProviderState = () => ({
      localClis: [],
      localModels: [],
      profiles: [],
      researchProfiles: [
        {
          configured: braveConfigured,
          id: "brave",
          provider: "Brave Search",
        },
        { configured: false, id: "tavily", provider: "Tavily" },
        { configured: false, id: "perplexity", provider: "Perplexity" },
        { configured: false, id: "firecrawl", provider: "Firecrawl" },
        {
          configured: true,
          id: "duckduckgo",
          provider: "Built-in web search",
        },
      ],
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
        },
        provider: {
          configureResearchBrave: async () => {
            calls.push("brave");
            braveConfigured = true;
            return makeProviderState();
          },
          getState: async () => makeProviderState(),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Models" }).click();
  await page.getByText("More keys and your own model server").click();

  const items = page
    .getByRole("list", { name: "Web search keys" })
    .locator("li");
  await expect(items.first()).toContainText("Brave Search");
  await page.getByRole("button", { name: "Enter Brave Search key" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Web search key saved securely.",
  );

  const recorded = await page.evaluate(
    () => (window as unknown as { __researchCalls: string[] }).__researchCalls,
  );
  expect(recorded).toEqual(["brave"]);
});
