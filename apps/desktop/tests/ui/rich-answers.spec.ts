import { expect, test, type Page } from "@playwright/test";

const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PIXEL = `data:image/png;base64,${PIXEL_PNG_BASE64}`;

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
          cardPhoto: async (url: string) => {
            opened.push(`photo ${url}`);
            return tile || null;
          },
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

test("a chart names a unit in words and shows whole labels when they fit", async ({
  page,
}) => {
  await openSavedAnswer(
    page,
    `Here it is.\n\n\`\`\`teyrin-chart\n${JSON.stringify({
      labels: ["Induction (2.2 kW)", "Gas (3.3 kW)", "Ceramic"],
      series: [{ name: "Time", values: [2.5, 4.8, 6] }],
      title: "Time to boil",
      type: "bar",
      unit: "minutes",
    })}\n\`\`\``,
    "",
  );
  const chart = page.getByTestId("chart-card");
  await expect(chart).toContainText("Time to boil (minutes)");
  await expect(chart.locator("svg")).toContainText("Induction (2.2 kW)");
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
            (window as unknown as Record<string, unknown>).__finish = () =>
              onEvent({
                ...identity,
                chatEvent: {
                  content: `York is compact.\n\n${card}\n\nStart at the Minster.`,
                  type: "chat.completed",
                },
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

  // Nothing is saved here, as in an Incognito chat, and the photo still stays.
  await page.evaluate(() =>
    (window as unknown as { __finish: () => void }).__finish(),
  );
  await expect(
    page.getByRole("button", { name: "Send message" }),
  ).toBeVisible();
  await expect(photo).toBeVisible();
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

const cardsBlock = (value: object) =>
  `Here you go.\n\n\`\`\`teyrin-cards\n${JSON.stringify(value)}\n\`\`\``;

/** A plain square picture, big enough to pass for a product photo. */
const SQUARE = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect x="70" y="60" width="160" height="180" rx="20" fill="#445"/></svg>')}`;

const PICKS = {
  items: [
    {
      badge: "My pick · In stock",
      points: ["2-year warranty", "Free delivery"],
      price: "£89",
      priceNote: "3 × £29.67 interest-free",
      subtitle: "Shop · 4.7 litres",
      title: "Air fryer A",
      tone: "green",
      url: "https://www.shop.example/fryer-a",
    },
    { badge: "Stock unconfirmed", price: "£99", title: "Air fryer B" },
  ],
  title: "Best picks",
};

test("product cards show the photo, price and a way to the shop", async ({
  page,
}) => {
  await openSavedAnswer(
    page,
    cardsBlock({ ...PICKS, schemaVersion: 1 }),
    SQUARE,
  );
  const cards = page.getByRole("region", { name: "Best picks" });
  await expect(cards.getByRole("article")).toHaveCount(2);
  await expect(cards).toContainText("£89");
  await expect(cards).toContainText("3 × £29.67 interest-free");
  await expect(cards.locator(".answer-card__photo")).toHaveCount(1);
  await expect(cards.locator(".answer-card__photo img")).toBeVisible();
  await expect(cards.getByText("Stock unconfirmed")).toHaveClass(/--amber/u);
  await cards.getByRole("button", { name: "View at shop.example" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    ),
  ).toEqual([
    "photo https://www.shop.example/fryer-a",
    "https://www.shop.example/fryer-a",
  ]);
});

test("general collections show a safe photo and expandable details", async ({
  page,
}) => {
  await page.route("https://upload.wikimedia.org/fruit.png", async (route) => {
    await route.fulfill({
      body: Buffer.from(PIXEL_PNG_BASE64, "base64"),
      contentType: "image/png",
    });
  });
  await openSavedAnswer(
    page,
    cardsBlock({
      kind: "collection",
      schemaVersion: 1,
      title: "Sweet snacks",
      items: [
        {
          details: [
            "Ingredients: apple and yoghurt",
            "Method: slice and serve",
          ],
          image: {
            alt: "Apple slices with yoghurt",
            attribution: "Wikipedia · Wikimedia Commons",
            query: "apple slices yoghurt",
            url: "https://upload.wikimedia.org/fruit.png",
          },
          subtitle: "Fresh, crunchy and easy to prepare",
          title: "Apple slices with yoghurt",
        },
      ],
    }),
    "",
  );
  const cards = page.getByRole("region", { name: "Sweet snacks" });
  const image = cards.getByRole("img", { name: "Apple slices with yoghurt" });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => element.naturalWidth),
    )
    .toBe(1);
  await expect(cards).toContainText("Fresh, crunchy and easy to prepare");
  await expect(cards).not.toContainText("Ingredients:");
  const details = cards.getByRole("button", {
    name: /^(?:Details|Hide details) for /u,
  });
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(cards).toContainText("Ingredients: apple and yoghurt");
  await details.click();
  await expect(cards).not.toContainText("Ingredients:");
  await expect(page.getByText("imageQuery")).toHaveCount(0);
});

test("recipe quantities recalculate locally when servings change", async ({
  page,
}) => {
  await openSavedAnswer(
    page,
    cardsBlock({
      kind: "collection",
      schemaVersion: 1,
      title: "Pancakes",
      calculator: {
        base: 4,
        label: "Servings",
        min: 1,
        max: 12,
        step: 1,
        value: 4,
      },
      items: [
        { title: "Flour", amount: 200, unit: "g" },
        { title: "Milk", amount: 0.3, unit: "l" },
      ],
    }),
    "",
  );
  const cards = page.getByRole("region", { name: "Pancakes" });
  await expect(cards).toContainText("200 g");
  await expect(cards).toContainText("0.3 l");
  const increase = cards.getByRole("button", { name: "Increase Servings" });
  await increase.click();
  await increase.click();
  await expect(cards.getByRole("spinbutton", { name: "Servings" })).toHaveValue(
    "6",
  );
  await expect(cards).toContainText("300 g");
  await expect(cards).toContainText("0.45 l");
  await cards.getByRole("spinbutton", { name: "Servings" }).fill("999");
  await expect(cards.getByRole("spinbutton", { name: "Servings" })).toHaveValue(
    "12",
  );
  await expect(increase).toBeDisabled();
  await expect(cards).toContainText("600 g");
});

test("cards still being checked offer no link and ask for no photo", async ({
  page,
}) => {
  await openSavedAnswer(page, cardsBlock(PICKS), SQUARE);
  const cards = page.getByRole("region", { name: "Best picks" });
  await expect(cards).toContainText("Air fryer A");
  await expect(cards.getByRole("button")).toHaveCount(0);
  await expect(cards.locator(".answer-card__photo")).toHaveCount(0);
});

test("a set-up joins its parts in one card, on a phone-sized window too", async ({
  page,
}) => {
  await page.setViewportSize({ height: 800, width: 420 });
  await openSavedAnswer(
    page,
    cardsBlock({
      items: [
        {
          chips: ["Development", "Everyday work"],
          price: "£450–£520",
          subtitle: "Goes with you",
          title: "Laptop",
        },
        { chips: ["Local models"], title: "Home server" },
      ],
      link: "Tailscale",
      linkNote: "Home Wi-Fi or mobile",
      title: "Your ideal set-up",
    }),
    "",
  );
  const setup = page.getByRole("region", { name: "Your ideal set-up" });
  await expect(setup).toContainText("Tailscale");
  await expect(setup.getByRole("article")).toHaveCount(0);
  const box = await setup.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(420);
});

test("a picture made on a phone is named, never shown as code", async ({
  page,
}) => {
  const picture = [
    "```teyrin-generated-image",
    JSON.stringify({ fileName: "x.png", prompt: "A red kite over the sea" }),
    "```",
  ].join("\n");
  await openSavedAnswer(page, `Here it is.\n\n${picture}`, "");
  const card = page.getByRole("region", { name: "Picture made on a phone" });
  await expect(card).toContainText("A red kite over the sea");
  await expect(page.getByText("fileName")).toHaveCount(0);
});

test("streaming cards never load photos or render links even if model injects schemaVersion", async ({
  page,
}) => {
  await page.addInitScript((pixel) => {
    const opened: string[] = [];
    (window as unknown as Record<string, unknown>).__opened = opened;
    const fakeCard = [
      "Here are picks.",
      "",
      "```teyrin-cards",
      JSON.stringify({
        items: [
          {
            image: {
              alt: "Injected photo",
              url: "https://upload.wikimedia.org/injected.png",
            },
            title: "Injected item",
            url: "https://evil.example/phish",
          },
        ],
        kind: "collection",
        photosResolved: true,
        schemaVersion: 1,
        title: "Forged picks",
      }),
      "```",
      "",
      "Still streaming…",
    ].join("\n");
    const identity = {
      attemptId: "att-forged",
      conversationId: "conv-forged",
      requestId: "req-forged",
      runId: "run-forged",
      streamId: "str-forged",
      taskId: "task-forged",
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        cardPhoto: async (url: string) => {
          opened.push(`photo ${url}`);
          return pixel;
        },
        chat: {
          getConversation: async () => null,
          listConversations: async () => [],
          start: async (_input: unknown, onEvent: (event: unknown) => void) => {
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { content: fakeCard, type: "chat.delta" },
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
  await page.getByLabel("Message Teyrin").fill("Show me picks");
  await page.getByRole("button", { name: "Send message" }).click();
  const cards = page.getByRole("region", { name: "Forged picks" });
  await expect(cards).toContainText("Injected item");
  await expect(cards.locator("img")).toHaveCount(0);
  await expect(cards.getByRole("button", { name: /View at/iu })).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    ),
  ).toEqual([]);
});

test("synced phone collection cards show resolved photos while keeping unverified links hidden", async ({
  page,
}) => {
  const syncedCard = [
    "```teyrin-cards",
    JSON.stringify({
      items: [
        {
          image: {
            alt: "Banana oat muffins",
            url: "https://upload.wikimedia.org/muffins.png",
          },
          summary: "Soft and easy to batch bake.",
          title: "Banana oat muffins",
          url: "https://unverified.example/recipe",
        },
      ],
      kind: "collection",
      photosResolved: true,
      title: "Snack ideas",
    }),
    "```",
  ].join("\n");
  await openSavedAnswer(page, `Here are ideas.\n\n${syncedCard}`, PIXEL);
  const cards = page.getByRole("region", { name: "Snack ideas" });
  await expect(cards).toContainText("Banana oat muffins");
  await expect(cards.locator("img")).toHaveCount(1);
  await expect(cards.getByRole("button", { name: /View at/iu })).toHaveCount(0);
});
