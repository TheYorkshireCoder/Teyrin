import { expect, test, type Page } from "@playwright/test";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const CHART = [
  "```teyrin-chart",
  JSON.stringify({
    labels: ["2023", "2024", "2025"],
    note: "Made-up figures",
    series: [
      { name: "North", values: [100, 120, 140] },
      { name: "South", values: [200, null, 260] },
    ],
    title: "Average price",
    type: "line",
    unit: "£",
  }),
  "```",
].join("\n");

const MAP = [
  "```teyrin-map",
  JSON.stringify({
    places: [
      {
        description: "Church in York",
        lat: 53.962,
        lon: -1.0819,
        name: "York Minster",
        url: "https://en.wikipedia.org/wiki/York_Minster",
      },
      {
        imageUrl: "https://attacker.example/p.png",
        lat: 53.9586,
        lon: -1.0803,
        name: "The Shambles",
      },
    ],
    schemaVersion: 1,
    title: "Places in this answer · York",
  }),
  "```",
].join("\n");

/** The smallest useful map tile: land everywhere, and one named town. */
function makeShapes(): number[] {
  const bytes = (field: number, body: readonly number[]) => [
    (field << 3) | 2,
    body.length,
    ...body,
  ];
  const text = (field: number, value: string) =>
    bytes(field, [...Buffer.from(value)]);
  const layer = (
    name: string,
    type: number,
    geometry: readonly number[],
    tags: readonly (readonly [string, string])[],
  ) =>
    bytes(3, [
      ...text(1, name),
      ...bytes(2, [
        ...bytes(
          2,
          tags.flatMap((_, index) => [index, index]),
        ),
        (3 << 3) | 0,
        type,
        ...bytes(4, geometry),
      ]),
      ...tags.flatMap(([key]) => text(3, key)),
      ...tags.flatMap(([, value]) => bytes(4, text(1, value))),
      ...[(5 << 3) | 0, 32],
    ]);
  return [
    // Move to the corner, three lines round the edge, and close.
    ...layer(
      "earth",
      3,
      [9, 0, 0, 26, 64, 0, 0, 64, 63, 0, 15],
      [["kind", "earth"]],
    ),
    ...layer(
      "places",
      1,
      [9, 32, 32],
      [
        ["kind", "locality"],
        ["kind_detail", "town"],
        ["name", "York"],
      ],
    ),
  ];
}

async function openSavedAnswer(
  page: Page,
  content: string,
  tile: string,
  shapes?: readonly number[],
) {
  await page.addInitScript(
    ({ content, shapes, tile }) => {
      const conversation = {
        id: "c-rich",
        messages: [
          { content: "Show me", id: "u-1", role: "user" },
          { content, id: "a-1", role: "assistant" },
        ],
        pinned: false,
        runs: [],
        title: "Rich answer",
        updatedAt: "2026-12-30T12:00:00.000Z",
      };
      const opened: string[] = [];
      (window as unknown as Record<string, unknown>).__opened = opened;
      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          chat: {
            getConversation: async () => conversation,
            listConversations: async () => [conversation],
          },
          ...(shapes ? { mapShapes: async () => Uint8Array.from(shapes) } : {}),
          mapTile: async () => {
            opened.push("picture");
            return tile || null;
          },
          openExternal: async (url: string) => {
            opened.push(url);
            return { opened: true };
          },
        },
      });
    },
    { content, shapes, tile },
  );
  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Rich answer" }).click();
}

test("a chart can be switched, filtered and read as a table", async ({
  page,
}) => {
  await openSavedAnswer(page, `Here it is.\n\n${CHART}`, "");
  const chart = page.getByTestId("chart-card");
  await expect(chart).toContainText("Average price");
  await expect(chart).toContainText("Made-up figures");
  const south = chart.getByRole("button", { name: "South" });
  await south.click();
  await expect(south).toHaveAttribute("aria-pressed", "false");
  await south.click();
  await chart.getByRole("button", { exact: true, name: "Table" }).click();
  await expect(chart.getByRole("cell", { name: "£260" })).toBeVisible();
  await expect(chart).not.toContainText("teyrin-chart");
});

test("a map shows its places, moves, and credits OpenStreetMap", async ({
  page,
}) => {
  const outside: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("attacker")) outside.push(request.url());
  });
  await openSavedAnswer(page, `Two places.\n\n${MAP}`, PIXEL);
  const map = page.getByTestId("map-card");
  await expect(map).toContainText("Places in this answer · York");
  await expect(map.locator(".map-card__tile").first()).toBeVisible();
  await expect(
    map.getByRole("link", { name: "© OpenStreetMap contributors" }),
  ).toBeVisible();
  const pin = map.getByRole("button", { name: "1: York Minster" });
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await map.getByRole("button", { name: "Zoom in" }).click();
  await map.getByRole("button", { name: "Show all" }).click();
  await expect(map.getByRole("button", { name: "Show all" })).toHaveCount(0);
  await map.getByRole("link", { name: "Read on Wikipedia" }).click();
  expect(
    await page.evaluate(() =>
      (window as unknown as { __opened: string[] }).__opened.filter(
        (entry) => entry !== "picture",
      ),
    ),
  ).toEqual(["https://en.wikipedia.org/wiki/York_Minster"]);
  expect(outside).toEqual([]);
});

test("Teyrin's own map is drawn in the app's colours, light and dark", async ({
  page,
}) => {
  await openSavedAnswer(page, `Two places.\n\n${MAP}`, PIXEL, makeShapes());
  const canvas = page.getByTestId("map-shapes");
  await expect(canvas).toBeVisible();
  const corner = () =>
    canvas.evaluate((element: HTMLCanvasElement) =>
      [
        ...element.getContext("2d")!.getImageData(3, 3, 1, 1).data.slice(0, 3),
      ].join(),
    );
  const land = () =>
    canvas.evaluate((element) => {
      const hex = getComputedStyle(element)
        .getPropertyValue("--teyrin-map-land")
        .trim();
      return [1, 3, 5]
        .map((at) => Number.parseInt(hex.slice(at, at + 2), 16))
        .join();
    });
  for (const theme of ["light", "dark"]) {
    await page.evaluate((next) => {
      document.documentElement.dataset["theme"] = next;
    }, theme);
    await expect
      .poll(async () => (await corner()) === (await land()))
      .toBe(true);
  }
  await page
    .getByTestId("map-card")
    .getByRole("button", { name: "Zoom in" })
    .click();
  await expect(canvas).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    ),
  ).toEqual([]);
});

test("a map that cannot be read falls back to the pictures", async ({
  page,
}) => {
  await openSavedAnswer(page, `Two places.\n\n${MAP}`, PIXEL, [26, 9, 1]);
  await expect(page.locator(".map-card__tile").first()).toBeVisible();
  await expect(page.getByTestId("map-shapes")).toHaveCount(0);
});

test("without map pictures the places are still listed", async ({ page }) => {
  await openSavedAnswer(page, `Two places.\n\n${MAP}`, "");
  const map = page.getByTestId("map-card");
  await expect(map.getByText("The Shambles")).toBeVisible();
  await expect(map.locator(".map-card__frame")).toBeHidden();
});

test("photos appear before the first word and stay under the first paragraph", async ({
  page,
}) => {
  await page.addInitScript((pixel) => {
    const card = `\`\`\`teyrin-gallery\n${JSON.stringify({
      images: [
        {
          alt: "York Minster",
          attribution: "Wikipedia · Wikimedia Commons",
          dataUrl: pixel,
          sourceTitle: "York",
          sourceUrl: "https://en.wikipedia.org/wiki/York",
          url: "https://upload.wikimedia.org/york.png",
        },
      ],
      schemaVersion: 1,
      title: "York",
    })}\n\`\`\``;
    const identity = {
      attemptId: "att-1",
      conversationId: "conv-york",
      requestId: "req-1",
      runId: "run-1",
      streamId: "str-1",
      taskId: "task-1",
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => null,
          listConversations: async () => [],
          start: async (_input: unknown, onEvent: (event: unknown) => void) => {
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { card, type: "chat.early_card" },
            });
            (window as unknown as Record<string, unknown>).__write = (
              content: string,
            ) =>
              onEvent({
                ...identity,
                chatEvent: { content, type: "chat.delta" },
              });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
      },
    });
  }, PIXEL);
  await page.goto("/");
  await page.getByLabel("Message Teyrin").fill("A weekend in York");
  await page.getByRole("button", { name: "Send message" }).click();
  const photo = page.locator(".msg--assistant img").first();
  await expect(photo).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { __write: (text: string) => void }).__write(
      "York is compact.\n\nStart at the Minster.",
    ),
  );
  await expect(page.getByText("Start at the Minster.")).toBeVisible();
  const top = async (text: string) =>
    (await page.getByText(text).boundingBox())!.y;
  const photoTop = (await photo.boundingBox())!.y;
  expect(await top("York is compact.")).toBeLessThan(photoTop);
  expect(await top("Start at the Minster.")).toBeGreaterThan(photoTop);
});

test("a bold title stays on its own line and tick boxes show once", async ({
  page,
}) => {
  await openSavedAnswer(
    page,
    "**The core idea**\nHeat moves from warm to cold.\n\n- [ ] Book a survey",
    "",
  );
  await expect(page.locator(".md-paragraph--title")).toHaveText(
    "The core idea",
  );
  await expect(page.locator(".md-paragraph--titled")).toHaveText(
    "Heat moves from warm to cold.",
  );
  await expect(page.locator(".msg--assistant")).not.toContainText("[ ]");
});
