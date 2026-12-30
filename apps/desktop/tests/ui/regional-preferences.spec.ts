import { expect, test } from "@playwright/test";

test("Region & Units settings persist changes and convert WeatherCard to Fahrenheit and mph", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let regional = {
      currencyDisplay: "AUTO" as "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD",
      dateFormat: "auto" as "auto" | "dmy" | "iso" | "mdy",
      regionCountry: "AUTO",
      schemaVersion: 1 as const,
      unitSystem: "auto" as "auto" | "metric" | "uk" | "us",
    };
    const now = "2026-12-30T09:00:00.000Z";
    const conv = {
      id: "conv_weather_units",
      messages: [
        {
          content: "Weather in Newcastle?",
          id: "u1",
          role: "user",
        },
        {
          content: [
            "Cool day ahead.",
            "",
            "```teyrin-weather",
            JSON.stringify({
              dateLabel: "Today · Wed 30 Dec",
              hourly: [
                {
                  icon: "partly_cloudy",
                  rainPct: 10,
                  tempC: 10,
                  time: "09:00",
                  windKmh: 16,
                },
                {
                  icon: "cloud",
                  rainPct: 15,
                  tempC: 12,
                  time: "12:00",
                  windKmh: 20,
                },
              ],
              location: "Newcastle, UK",
              summary: "Partly cloudy",
              tempRangeC: "10–12°C",
              windSummary: "Wind 16–20 km/h · feels like 8–10°C",
            }),
            "```",
          ].join("\n"),
          id: "a1",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "Newcastle weather",
      updatedAt: now,
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        about: { get: async () => ({ crashes: 0, version: "0.10.28" }) },
        chat: {
          getConversation: async () => conv,
          listConversations: async () => [conv],
        },
        preferences: {
          getRegional: async () => regional,
          setRegional: async (patch: Partial<typeof regional>) => {
            regional = { ...regional, ...patch, schemaVersion: 1 };
            return regional;
          },
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [],
            researchProfiles: [],
          }),
          setDisabled: async () => undefined,
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Appearance" }).click();
  const regionSection = page.getByRole("region", { name: "Region & Units" });
  await expect(regionSection).toBeVisible();
  await regionSection.getByRole("button", { name: "US (°F, mph)" }).click();
  await regionSection
    .getByRole("combobox", { name: "Region" })
    .selectOption("US");
  await regionSection
    .getByRole("combobox", { name: "Currency" })
    .selectOption("EUR");
  await regionSection.getByRole("button", { name: "2026-12-30" }).click();

  await expect(
    regionSection.getByRole("combobox", { name: "Region" }),
  ).toHaveValue("US");
  await expect(
    regionSection.getByRole("combobox", { name: "Currency" }),
  ).toHaveValue("EUR");

  await page
    .locator(".sidebar__chat-btn", { hasText: "Newcastle weather" })
    .click();
  await expect(page.locator(".weather-card__range")).toHaveText("50–54°F");
  await expect(page.locator(".weather-card__slot-temp").first()).toHaveText(
    "50°F",
  );
  await expect(page.locator(".weather-card__slot-wind").first()).toHaveText(
    "10 mph",
  );
  await expect(page.locator(".weather-card__wind")).toContainText(
    "Wind 10–12 mph · feels like 46–50°F",
  );
});

test("Display currency and ISO date format update spending and date views live", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let regional = {
      currencyDisplay: "AUTO" as "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD",
      dateFormat: "auto" as "auto" | "dmy" | "iso" | "mdy",
      regionCountry: "AUTO",
      schemaVersion: 1 as const,
      unitSystem: "auto" as "auto" | "metric" | "uk" | "us",
    };
    const usageSummary = {
      month: {
        costUsd: 12.34,
        requests: 8,
        tokensIn: 1000,
        tokensOut: 2000,
        unpricedRequests: 0,
      },
      today: {
        costUsd: 1.25,
        requests: 2,
        tokensIn: 200,
        tokensOut: 400,
        unpricedRequests: 0,
      },
      week: [
        {
          costUsd: 1.25,
          day: "2026-12-30",
          requests: 2,
          tokensIn: 200,
          tokensOut: 400,
          unpricedRequests: 0,
        },
      ],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        about: { get: async () => ({ crashes: 0, version: "0.10.28" }) },
        chat: {
          getConversation: async () => null,
          listConversations: async () => [],
        },
        preferences: {
          getRegional: async () => regional,
          setRegional: async (patch: Partial<typeof regional>) => {
            regional = { ...regional, ...patch, schemaVersion: 1 };
            return regional;
          },
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [],
            researchProfiles: [],
          }),
          setDisabled: async () => undefined,
        },
        usage: { summary: async () => usageSummary },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Safety" }).click();
  await expect(page.getByText("$1.25").first()).toBeVisible();

  await page.getByRole("tab", { name: "Appearance" }).click();
  const regionSection = page.getByRole("region", { name: "Region & Units" });
  await regionSection
    .getByRole("combobox", { name: "Currency" })
    .selectOption("GBP");
  await regionSection.getByRole("button", { name: "2026-12-30" }).click();

  await page.getByRole("tab", { name: "Safety" }).click();
  await expect(page.getByText("£1.25").first()).toBeVisible();
  await page.getByText("Day by day").click();
  await expect(
    page.getByLabel("Spending day by day").getByText("2026-12-30"),
  ).toBeVisible();
});
