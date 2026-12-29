import { expect, test } from "@playwright/test";

function mockAutomationsWithCloudBriefings(signedIn: boolean) {
  const savedPayloads: Record<string, unknown>[] = [];
  (
    window as unknown as {
      __savedBriefingPayloads?: Record<string, unknown>[];
    }
  ).__savedBriefingPayloads = savedPayloads;

  let briefings: {
    dayOfWeek?: number | null;
    enabled: boolean;
    hourUtc: number;
    id: string;
    includeConnectorIds: string[];
    includeWeather: boolean;
    localHour?: number;
    localMinute?: number;
    minuteUtc: number;
    pausedReason?: string | null;
    promptTemplate?: string | null;
    scheduleKind: "daily" | "weekdays" | "weekly";
    timezone?: string;
    title: string;
    weatherLocation?: string | null;
  }[] = signedIn
    ? [
        {
          enabled: true,
          hourUtc: 7,
          id: "brief_existing",
          includeConnectorIds: ["microsoft_365"],
          includeWeather: true,
          localHour: 7,
          localMinute: 0,
          minuteUtc: 0,
          scheduleKind: "weekdays",
          timezone: "Europe/London",
          title: "Weekday chief briefing",
          weatherLocation: "London",
        },
        {
          enabled: false,
          hourUtc: 8,
          id: "brief_paused_sub",
          includeConnectorIds: [],
          includeWeather: true,
          localHour: 8,
          localMinute: 0,
          minuteUtc: 0,
          pausedReason: "subscription_inactive",
          scheduleKind: "daily",
          timezone: "Europe/London",
          title: "Weekend weather check",
        },
      ]
    : [];

  let runs: {
    briefingId: string;
    contentMarkdown: string;
    createdAt: string;
    expiresAt: string;
    runId: string;
    status: "completed" | "failed" | "partial" | "skipped";
    title: string;
  }[] = signedIn
    ? [
        {
          briefingId: "brief_existing",
          contentMarkdown: "### Morning summary\n- 2 unread priority emails",
          createdAt: "2026-12-29T08:00:00.000Z",
          expiresAt: "2027-01-28T08:00:00.000Z",
          runId: "run_prev_1",
          status: "completed",
          title: "Weekday chief briefing",
        },
        {
          briefingId: "brief_existing",
          contentMarkdown:
            "### Partial briefing\n- Weather loaded\n- Calendar could not be read",
          createdAt: "2026-12-28T08:00:00.000Z",
          expiresAt: "2027-01-27T08:00:00.000Z",
          runId: "run_prev_partial",
          status: "partial",
          title: "Weekday chief briefing",
        },
      ]
    : [];

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      chat: {
        listConversations: async () => [],
      },
      cloudSync: {
        deleteCloudBriefing: async (input: { id: string }) => {
          briefings = briefings.filter((b) => b.id !== input.id);
          runs = runs.filter((r) => r.briefingId !== input.id);
          return { deleted: true as const, ok: true as const };
        },
        listCloudBriefingRuns: async () => ({ runs }),
        listCloudBriefings: async () => ({
          available: true,
          briefings,
          hasPaidPlan: signedIn,
        }),
        listCloudConnectors: async () => ({
          available: true,
          connectors: signedIn
            ? [
                {
                  connectorId: "microsoft_365",
                  displayName: "Microsoft 365",
                  enabled: true,
                  executionBadge: "Via Teyrin Cloud" as const,
                  hasSecret: true,
                  providerKind: "microsoft_365" as const,
                  updatedAt: "2026-12-29T07:00:00.000Z",
                  zdrRequired: false,
                },
              ]
            : [],
          googleCloudConnectorsEnabled: false,
          hasPaidPlan: signedIn,
        }),
        onUpdated: () => () => undefined,
        runCloudBriefingNow: async (input: { id: string }) => {
          const target = briefings.find((b) => b.id === input.id);
          const run = {
            briefingId: input.id,
            contentMarkdown:
              "### Fresh Cloud Briefing\n- Clear skies in London\n- No urgent blockers",
            createdAt: "2026-12-29T10:15:00.000Z",
            expiresAt: "2027-01-28T10:15:00.000Z",
            runId: `run_live_${runs.length + 1}`,
            status: "completed" as const,
            title: target?.title ?? "Cloud briefing",
          };
          runs = [run, ...runs];
          return {
            ok: true as const,
            push: { failed: 0, sent: 1, skippedQuietHours: 0 },
            run,
          };
        },
        saveCloudBriefing: async (input: {
          dayOfWeek?: number | null;
          enabled?: boolean;
          hourUtc?: number;
          id?: string;
          includeConnectorIds?: string[];
          includeWeather?: boolean;
          localHour?: number;
          localMinute?: number;
          minuteUtc?: number;
          promptTemplate?: string | null;
          scheduleKind: "daily" | "weekdays" | "weekly";
          timezone?: string;
          title: string;
          weatherLocation?: string | null;
        }) => {
          savedPayloads.push({ ...input });
          const id = input.id ?? `brief_new_${briefings.length + 1}`;
          const saved = {
            ...(input.dayOfWeek !== undefined
              ? { dayOfWeek: input.dayOfWeek }
              : {}),
            enabled: input.enabled !== false,
            hourUtc: input.hourUtc ?? input.localHour ?? 8,
            id,
            includeConnectorIds: input.includeConnectorIds ?? [],
            includeWeather: input.includeWeather === true,
            ...(input.localHour !== undefined
              ? { localHour: input.localHour }
              : {}),
            ...(input.localMinute !== undefined
              ? { localMinute: input.localMinute }
              : {}),
            minuteUtc: input.minuteUtc ?? input.localMinute ?? 0,
            ...(input.promptTemplate !== undefined
              ? { promptTemplate: input.promptTemplate }
              : {}),
            scheduleKind: input.scheduleKind,
            ...(input.timezone ? { timezone: input.timezone } : {}),
            title: input.title,
            ...(input.weatherLocation !== undefined
              ? { weatherLocation: input.weatherLocation }
              : {}),
          };
          const exists = briefings.some((b) => b.id === id);
          briefings = exists
            ? briefings.map((b) => (b.id === id ? saved : b))
            : [saved, ...briefings];
          return { briefing: saved, ok: true as const };
        },
      },
      schedule: {
        create: async () => ({ scheduleId: "unused" }),
        list: async () => [],
      },
    },
  });
}

test("Cloud Briefings (24/7) panel is hidden when not signed into Teyrin Cloud", async ({
  page,
}) => {
  await page.addInitScript(mockAutomationsWithCloudBriefings, false);
  await page.setViewportSize({ height: 860, width: 1280 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Automations" }),
  ).toBeVisible();
  await expect(page.getByTestId("cloud-briefings-panel")).toHaveCount(0);
});

test("Cloud Briefings (24/7) panel lists, creates, toggles, runs now, and deletes briefings when signed in", async ({
  page,
}) => {
  await page.addInitScript(mockAutomationsWithCloudBriefings, true);
  await page.setViewportSize({ height: 860, width: 1280 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();

  const panel = page.getByTestId("cloud-briefings-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Cloud briefings (24/7)");
  await expect(panel).toContainText("Weekday chief briefing");
  await expect(panel).toContainText("Weekdays at 07:00 (Europe/London)");
  // Finding 4: paused briefings clearly show pausedReason (not bare "Paused")
  const pausedBadge = page.getByTestId(
    "cloud-briefing-paused-brief_paused_sub",
  );
  await expect(pausedBadge).toBeVisible();
  await expect(pausedBadge).toHaveText(
    "Paused — subscription inactive (resumes automatically once renewed)",
  );
  await expect(pausedBadge).toHaveClass(/tag--warning/u);

  // Verify partial run status renders with a clear warning badge
  const partialBadge = page.getByTestId(
    "cloud-briefing-run-status-run_prev_partial",
  );
  await expect(partialBadge).toBeVisible();
  await expect(partialBadge).toHaveText("Partial");
  await expect(partialBadge).toHaveClass(/tag--warning/u);

  // 1. Add a new briefing via quick form and assert localHour, localMinute, and IANA timezone are sent
  await page.getByTestId("cloud-briefing-add-btn").click();
  await page.getByTestId("cloud-briefing-title-input").fill("Friday wrap-up");
  await page
    .getByTestId("cloud-briefing-cadence-select")
    .selectOption("weekly");
  await page.getByTestId("cloud-briefing-day-select").selectOption("5");
  await page.getByTestId("cloud-briefing-time-input").fill("09:45");
  await page.getByTestId("cloud-briefing-weather-location").fill("Bristol, UK");
  await page.getByTestId("cloud-briefing-save-btn").click();
  await expect(panel).toContainText("Friday wrap-up");
  await expect(panel).toContainText("Weekly (Fri) at 09:45");

  const { expectedTz, savedPayloads } = await page.evaluate(() => ({
    expectedTz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    savedPayloads:
      (
        window as unknown as {
          __savedBriefingPayloads?: Record<string, unknown>[];
        }
      ).__savedBriefingPayloads ?? [],
  }));
  expect(savedPayloads.length).toBeGreaterThanOrEqual(1);
  expect(savedPayloads[0]?.["localHour"]).toBe(9);
  expect(savedPayloads[0]?.["localMinute"]).toBe(45);
  expect(savedPayloads[0]?.["timezone"]).toBe(expectedTz);
  expect(savedPayloads[0]?.["dayOfWeek"]).toBe(5);

  // 2. Run existing briefing now -> renders markdown output immediately
  await page.getByTestId("cloud-briefing-run-now-brief_existing").click();
  await expect(page.getByTestId("cloud-briefing-runs")).toContainText(
    "Fresh Cloud Briefing",
  );
  await expect(page.getByTestId("cloud-briefing-runs")).toContainText(
    "Clear skies in London",
  );

  // 3. Toggle enabled off -> shows Paused tag
  await page
    .getByRole("switch", { name: "Enable Weekday chief briefing" })
    .click();
  await expect(
    page.getByTestId("cloud-briefing-row-brief_existing"),
  ).toContainText("Paused");

  // 4. Delete briefing -> removed cleanly
  await page.getByTestId("cloud-briefing-delete-brief_existing").click();
  await expect(
    page.getByTestId("cloud-briefing-row-brief_existing"),
  ).toHaveCount(0);
});
