import { expect, test } from "@playwright/test";

import { openWorkStudio } from "./go-to.js";

test("offline quote example works from onboarding and handles ties, leads, unresolved scope, VAT conflicts and 390px width", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let state = {
      apiKeysOptional: true as const,
      approvedProviders: [] as string[],
      completed: false,
      configuredApiKeyProviders: [] as string[],
      dismissed: false,
      localModelsCount: 0,
      providers: [],
      shouldPrompt: true,
      unattendedSubscriptionAllowed: false,
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        onboarding: {
          complete: async () => {
            state = { ...state, dismissed: true, shouldPrompt: false };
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
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Try an offline example" }).click();

  const card = page.getByTestId("offline-quote-example");
  await expect(card).toBeVisible();
  await expect(page.getByTestId("offline-example-badge")).toContainText(
    "Offline example",
  );
  await expect(page.getByTestId("offline-example-badge")).toContainText(
    "no AI or internet used",
  );

  // Default allowances: Harlow £18,400 + £350 = £18,750 vs Northgate £16,900 + £4,400 = £21,300
  const northgate = page.getByTestId("quote-allowance-northgate");
  await expect(page.getByTestId("offline-quote-verdict")).toContainText(
    "Harlow & Sons by £2,550",
  );

  // £1,850 produces an exact tie at £18,750
  await northgate.fill("1850");
  await expect(page.getByTestId("quote-adjusted-northgate")).toHaveText(
    "£18,750",
  );
  await expect(page.getByTestId("offline-quote-verdict")).toContainText(
    "Tie on adjusted total",
  );

  // £1,500 makes Northgate lead by £350
  await northgate.fill("1500");
  await expect(page.getByTestId("quote-adjusted-northgate")).toHaveText(
    "£18,400",
  );
  await expect(page.getByTestId("offline-quote-verdict")).toContainText(
    "Northgate Builders by £350",
  );

  // Clearing an allowance marks Unresolved scope and pauses ranking (never £0)
  await northgate.fill("");
  await expect(page.getByTestId("quote-adjusted-northgate")).toHaveText(
    "Unresolved",
  );
  await expect(page.getByTestId("offline-example-lead-banner")).toContainText(
    "Unresolved scope",
  );
  await expect(page.getByTestId("offline-quote-verdict")).toContainText(
    "ranking paused",
  );

  // Restore value and verify VAT conflict pauses ranking too
  await northgate.fill("1500");
  await page.getByLabel("Simulate conflicting VAT basis across quotes").check();
  await expect(page.getByTestId("offline-example-lead-banner")).toContainText(
    "VAT basis conflict",
  );

  // Responsive 390px viewport has no horizontal clipping
  await page.setViewportSize({ height: 844, width: 390 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("FirstLaunchOnboarding unticking all detected providers skips cleanly", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const completeCalls: unknown[] = [];
    let state = {
      apiKeysOptional: true as const,
      approvedProviders: ["claude-cli"],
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
          installHint: "",
          installed: true,
          kind: "subscription" as const,
          loginHint: "",
          modelCount: 2,
          statusLabel: "Ready",
          subscriptionRestricted: true,
        },
      ],
      shouldPrompt: true,
      unattendedSubscriptionAllowed: false,
    };
    (window as unknown as Record<string, unknown>).__onboardCalls =
      completeCalls;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        onboarding: {
          complete: async (input: Record<string, unknown>) => {
            completeCalls.push(input);
            state = { ...state, dismissed: true, shouldPrompt: false };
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
  });

  await page.goto("/");
  const dialog = page.getByRole("dialog", { name: "You’re ready to go" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Use Claude (Subscription)").uncheck();
  await expect(
    dialog.getByRole("button", { name: "Look around first" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Look around first" }).click();
  await expect(dialog).toHaveCount(0);

  const calls = await page.evaluate(
    () => (window as unknown as { __onboardCalls: unknown[] }).__onboardCalls,
  );
  expect(calls).toEqual([{ dismiss: true }]);
});

test("Work Studio preserves unsaved drafts across workbook switches and reload", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const now = "2026-12-26T12:00:00.000Z";
    const projects = [
      {
        createdAt: now,
        defaultFolder: "/tmp/ws-drafts",
        description: "Multi-workbook draft persistence fixture",
        icon: "folder",
        id: "proj-drafts",
        name: "Quote Drafts",
        status: "active",
        updatedAt: now,
      },
    ];
    const workbooks: Record<string, { label: string; value: number }> = {
      "wb-a": { label: "Harlow.xlsx", value: 30 },
      "wb-b": { label: "Northgate.xlsx", value: 80 },
    };
    function buildState(sourceFileId = "wb-a") {
      const active = workbooks[sourceFileId] ?? workbooks["wb-a"]!;
      return {
        chart: {
          categories: ["Allowance"],
          series: [{ name: "Hours", unit: "h", values: [active.value] }],
          title: active.label,
        },
        currentRevision: 1,
        dependencies: [],
        editableControls: [
          {
            cellRef: "B2",
            label: "Estimate hours",
            max: 120,
            min: 10,
            step: 1,
            unit: "h",
            value: active.value,
          },
        ],
        empty: false,
        hasSpreadsheet: true,
        metrics: [
          {
            formattedValue: `${active.value} h`,
            id: "hours",
            label: "Hours",
            numericValue: active.value,
            sourceRef: "Quote!B2",
          },
        ],
        nonSpreadsheetFiles: [],
        projectId: "proj-drafts",
        projectName: "Quote Drafts",
        publishedRevision: 1,
        redoAvailable: false,
        revisions: [],
        schemaVersion: 1,
        selectedSheetName: "Quote",
        selectedSourceFileId: sourceFileId,
        sheets: [
          {
            columns: [
              { index: 0, kind: "text", name: "Item" },
              { index: 1, kind: "number", name: "Hours" },
            ],
            name: "Quote",
            rows: [
              [
                { computed: "Item", ref: "A1", value: "Item" },
                { computed: "Hours", ref: "B1", value: "Hours" },
              ],
              [
                { computed: "Estimate", ref: "A2", value: "Estimate" },
                {
                  computed: active.value,
                  ref: "B2",
                  unit: "h",
                  value: active.value,
                },
              ],
            ],
          },
        ],
        sourceModifiedExternally: false,
        sources: [
          {
            contentHash: "hash-a",
            displayName: "Harlow.xlsx",
            fileId: "wb-a",
            format: "xlsx",
            mediaType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
          {
            contentHash: "hash-b",
            displayName: "Northgate.xlsx",
            fileId: "wb-b",
            format: "xlsx",
            mediaType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        ],
        xmlPreview: `<quote>${active.value}</quote>`,
      };
    }

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        artifact: {
          list: async () => [],
          open: async () => ({ opened: true }),
        },
        chat: { listConversations: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects,
            revision: 1,
            selectedProjectId: "proj-drafts",
          }),
          getSettings: async (projectId: string) => ({
            instructions: "",
            linkedFiles: [],
            linkedFolders: [],
            projectId,
          }),
          selectProject: async () => ({
            projects,
            revision: 1,
            selectedProjectId: "proj-drafts",
          }),
        },
        workStudio: {
          apply: async (input: { sourceFileId?: string }) =>
            buildState(input.sourceFileId),
          load: async (input: { sourceFileId?: string }) =>
            buildState(input.sourceFileId),
          redo: async (input: { sourceFileId?: string }) =>
            buildState(input.sourceFileId),
          undo: async (input: { sourceFileId?: string }) =>
            buildState(input.sourceFileId),
        },
      },
    });
  });

  await page.goto("/");
  await openWorkStudio(page);
  await expect(page.getByTestId("work-studio")).toBeVisible();

  const slider = page.getByTestId("work-studio-control-B2");
  await slider.fill("64");
  await expect(page.getByTestId("work-studio-save-status")).toContainText(
    /unsaved/iu,
  );

  // Switch to workbook B and verify clean default value
  await page.getByTestId("work-studio-source-select").selectOption("wb-b");
  await expect(slider).toHaveValue("80");

  // Switch back to workbook A -> draft 64 is preserved!
  await page.getByTestId("work-studio-source-select").selectOption("wb-a");
  await expect(slider).toHaveValue("64");
  await expect(page.getByTestId("work-studio-save-status")).toContainText(
    /unsaved/iu,
  );

  // Reload page -> localStorage draft 64 is still preserved!
  await page.reload();
  await openWorkStudio(page);
  await expect(page.getByTestId("work-studio-control-B2")).toHaveValue("64");
  await expect(page.getByTestId("work-studio-save-status")).toContainText(
    /unsaved/iu,
  );
});
