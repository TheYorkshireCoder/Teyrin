import { expect, test } from "@playwright/test";

import { openWorkStudio } from "./ui/go-to.js";

test("1. Returning-user home-return-card appears in standard mode and stays hidden in Incognito", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const reopened: string[] = [];
    const openedArtifacts: Array<Record<string, unknown>> = [];
    (window as unknown as Record<string, unknown>).__returnProbe = {
      reopened,
      openedArtifacts,
    };

    const conv = {
      id: "conv-return-1",
      title: "Q3 Delivery Plan",
      pinned: false,
      updatedAt: "2026-12-15T10:00:00.000Z",
      messages: [
        { role: "user", content: "Prepare Q3 delivery summary." },
        { role: "assistant", content: "Here is the Q3 delivery summary." },
      ],
      runs: [],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async (id: string) => {
            reopened.push(id);
            return conv;
          },
          delete: async () => [],
          setPinned: async () => conv,
          clearIncognito: async () => ({ cleared: true }),
        },
        artifact: {
          list: async () => [
            {
              artifactId: "art-return-1",
              versionId: "ver-1",
              title: "Delivery Overview",
              format: "xlsx",
              createdAt: "2026-12-15T10:01:00.000Z",
              sizeBytes: 4096,
              status: "ready",
              verification: "passed",
            },
          ],
          open: async (input: Record<string, unknown>) => {
            openedArtifacts.push(input);
            return { opened: true };
          },
        },
      },
    });
  });

  await page.goto("/");

  const returnCard = page.getByTestId("home-return-card");
  await expect(returnCard).toBeVisible();
  await expect(returnCard).toContainText("Continue where you left off");
  await expect(returnCard).toContainText("Delivery Overview");
  await expect(returnCard).toContainText("Q3 Delivery Plan");

  // Incognito hides regular return-visit state
  await page.getByRole("button", { name: "Start Incognito chat" }).click();
  await expect(page.getByTestId("home-return-card")).toHaveCount(0);
  await page.getByRole("button", { name: /Clear & Exit/u }).click();
  await expect(page.getByTestId("home-return-card")).toBeVisible();

  // Clicking Open deliverable invokes artifact.open; clicking Resume chat opens conversation
  await page.getByTestId("home-return-open-artifact").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __returnProbe: {
                openedArtifacts: Array<Record<string, unknown>>;
              };
            }
          ).__returnProbe.openedArtifacts.length,
      ),
    )
    .toBe(1);

  await page.getByTestId("home-return-resume-chat").click();
  await expect(page.locator(".msg--assistant").last()).toContainText(
    "Here is the Q3 delivery summary.",
  );
});

test("2. Scoped CommandPalette indexes workspace files/deliverables and resets scope on close", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const now = "2026-12-15T09:00:00.000Z";
    const conv = {
      id: "conv-scope-1",
      title: "Budget Review Chat",
      pinned: false,
      updatedAt: now,
      messages: [{ role: "user", content: "Check budget" }],
      runs: [],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
        },
        project: {
          getCatalogue: async () => ({
            revision: 1,
            selectedProjectId: "proj-1",
            projects: [
              {
                id: "proj-1",
                name: "Phoenix Rollout",
                status: "active",
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
          select: async () => undefined,
          selectRoot: async () => undefined,
        },
        files: {
          list: async () => [
            {
              fileId: "file-spec-1",
              displayName: "rollout-brief.md",
              mimeType: "text/markdown",
              sizeBytes: 1200,
              status: "ready",
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
        artifact: {
          list: async () => [
            {
              artifactId: "art-scope-1",
              versionId: "ver-1",
              title: "Phoenix Financials",
              format: "xlsx",
              createdAt: now,
              sizeBytes: 2048,
              status: "ready",
              verification: "passed",
            },
          ],
          open: async () => ({ opened: true }),
        },
      },
    });
  });

  await page.goto("/");

  await page.getByRole("button", { name: "Quick search" }).click();
  const scopeTabs = page.getByTestId("palette-scope-tabs");
  await expect(scopeTabs).toBeVisible();
  await expect(scopeTabs.getByRole("tab", { name: "All" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Switch to Files scope: shows workspace file and deliverable, excludes Chats
  await scopeTabs.getByRole("tab", { name: "Files" }).click();
  await expect(
    page.getByRole("option", { name: /rollout-brief\.md/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("option", { name: /Phoenix Financials/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("option", { name: /Budget Review Chat/i }),
  ).toHaveCount(0);

  // Switch to Projects scope: shows Phoenix Rollout
  await scopeTabs.getByRole("tab", { name: "Projects" }).click();
  await expect(
    page.getByRole("option", { name: /Phoenix Rollout/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("option", { name: /rollout-brief\.md/i }),
  ).toHaveCount(0);

  // Close palette with Escape and reopen: scope resets cleanly to All
  await page.keyboard.press("Escape");
  await expect(scopeTabs).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(
    page.getByTestId("palette-scope-tabs").getByRole("tab", { name: "All" }),
  ).toHaveAttribute("aria-selected", "true");
});

test("3. Route disclosure shows Why this model? and opens Models & Keys", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const conv = {
      id: "conv-why-1",
      title: "Why this model test",
      pinned: false,
      updatedAt: "2026-12-15T10:30:00.000Z",
      messages: [
        { role: "user", content: "Summarise this quarterly memo." },
        {
          role: "assistant",
          content: "Here is the summary.",
          route: {
            provider: "ollama",
            model: "qwen2.5:14b",
            local: true,
            reason: "Kept on this Mac for restricted privacy.",
          },
          routeDecision: {
            version: "task-route-v1",
            resolvedMode: "ask",
            topology: "direct",
            domain: "general",
            stage: "deterministic",
            confidence: 0.94,
            readOnlyCeiling: true,
            decomposabilityScore: 0.1,
            reason: "Kept on this Mac for restricted privacy.",
            walletHint: "local",
          },
        },
      ],
      runs: [],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "Why this model test", exact: true })
    .click();

  const trustPill = page.getByTestId("route-trust-pill").first();
  await trustPill.click();

  const popover = page.getByTestId("route-trust-popover");
  await expect(popover).toBeVisible();
  await expect(popover).toContainText("Why this model?");
  await expect(popover).toContainText(
    "Kept on this Mac for restricted privacy.",
  );

  await popover.getByTestId("route-trust-models-btn").click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
});

test("4. ProjectsView home tabs and Work Studio data-driven controls, XML export, Apply, Compare, Undo, and empty state", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const now = "2026-12-15T11:00:00.000Z";
    const projects = [
      {
        id: "proj-studio",
        name: "Bridgewater Refit",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "proj-empty",
        name: "Empty Garden Project",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
    ];
    let selectedProjectId = "proj-studio";
    let appliedHours = 47;
    const history: number[] = [];

    function buildState(projectId: string) {
      if (projectId === "proj-empty") {
        return {
          schemaVersion: 1,
          projectId: "proj-empty",
          projectName: "Empty Garden Project",
          empty: true,
          hasSpreadsheet: false,
          sources: [],
          sheets: [],
          editableControls: [],
          metrics: [],
          xmlPreview: "",
          revisions: [],
          currentRevision: 1,
          publishedRevision: 1,
          dependencies: [],
          sourceModifiedExternally: false,
          nonSpreadsheetFiles: [],
        };
      }
      const totalHours = 25 + appliedHours;
      const totalCost = 1000 + appliedHours * 50;
      const currentRevision = 1 + history.length;
      const xmlPreview = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<workstudio project="Bridgewater Refit" source="Refit-Costs.xlsx" sheet="Costs" revision="${currentRevision}">`,
        `  <metrics><metric id="hours" label="Site hours">${totalHours}</metric></metrics>`,
        `  <rows><row row="2"><cell ref="B2" column="Hours">${appliedHours}</cell></row></rows>`,
        "</workstudio>",
      ].join("\n");
      return {
        schemaVersion: 1,
        projectId: "proj-studio",
        projectName: "Bridgewater Refit",
        empty: false,
        hasSpreadsheet: true,
        sources: [
          {
            fileId: "file-refit",
            displayName: "Refit-Costs.xlsx",
            format: "xlsx",
            mediaType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            contentHash: "abc12345def67890",
          },
        ],
        selectedSourceFileId: "file-refit",
        selectedSheetName: "Costs",
        sheets: [
          {
            name: "Costs",
            formulaCount: 1,
            columns: [
              {
                index: 0,
                name: "Phase",
                kind: "text",
                hasNegative: false,
                nonEmptyCount: 1,
                missingCount: 0,
              },
              {
                index: 1,
                name: "Hours",
                kind: "number",
                hasNegative: false,
                nonEmptyCount: 1,
                missingCount: 0,
                unit: "h",
              },
            ],
            rows: [
              [
                {
                  col: 1,
                  row: 1,
                  ref: "A1",
                  raw: "Phase",
                  computed: "Phase",
                  editable: false,
                  missing: false,
                },
                {
                  col: 2,
                  row: 1,
                  ref: "B1",
                  raw: "Hours",
                  computed: "Hours",
                  editable: false,
                  missing: false,
                },
              ],
              [
                {
                  col: 1,
                  row: 2,
                  ref: "A2",
                  raw: "Site",
                  computed: "Site",
                  editable: false,
                  missing: false,
                },
                {
                  col: 2,
                  row: 2,
                  ref: "B2",
                  raw: appliedHours,
                  computed: appliedHours,
                  editable: true,
                  missing: false,
                  unit: "h",
                },
              ],
            ],
          },
        ],
        editableControls: [
          {
            cellRef: "B2",
            label: "Site · Hours",
            value: appliedHours,
            min: 20,
            max: 70,
            step: 1,
            unit: "h",
          },
        ],
        metrics: [
          {
            id: "hours",
            label: "Total hours",
            value: totalHours,
            numericValue: totalHours,
            formattedValue: `${totalHours} h`,
            unit: "h",
            sourceRef: "Costs!B4",
          },
          {
            id: "cost",
            label: "Total cost",
            value: totalCost,
            numericValue: totalCost,
            formattedValue: `£${totalCost.toLocaleString("en-GB")}.00`,
            currency: "£",
            sourceRef: "Costs!C4",
          },
        ],
        chart: {
          title: "Costs overview",
          categories: ["Site"],
          series: [{ name: "Hours", values: [appliedHours], unit: "h" }],
        },
        ...(history.length > 0
          ? {
              compare: {
                fromRevision: 1,
                toRevision: currentRevision,
                cellDiffs: [
                  {
                    sheetName: "Costs",
                    cellRef: "B2",
                    label: "Hours",
                    previousValue: 47,
                    nextValue: appliedHours,
                  },
                ],
                metricDiffs: [
                  {
                    label: "Total hours",
                    fromFormatted: "72 h",
                    toFormatted: `${totalHours} h`,
                  },
                ],
              },
            }
          : {}),
        xmlPreview,
        revisions: history.map((_, idx) => ({
          revision: idx + 2,
          createdAt: now,
          sourceFileId: "file-refit",
          sourceHash: "abc12345",
          sheetName: "Costs",
          edits: [],
          metrics: [],
          xmlPreview,
        })),
        currentRevision,
        publishedRevision: 1,
        dependencies: [
          {
            id: "artifact:art-studio-1",
            kind: "deliverable",
            label: "Refit Executive Brief",
            format: "pdf",
            artifactId: "art-studio-1",
            revisionId: 1,
            stale: currentRevision > 1,
          },
        ],
        sourceModifiedExternally: false,
        nonSpreadsheetFiles: [],
      };
    }

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
        },
        project: {
          getCatalogue: async () => ({
            revision: 1,
            selectedProjectId,
            projects,
          }),
          selectProject: async (projectId: string) => {
            selectedProjectId = projectId;
            return {
              revision: 2,
              selectedProjectId,
              projects,
            };
          },
          getSettings: async (projectId: string) => ({
            projectId,
            instructions: "",
            linkedFiles: [],
            linkedFolders: [],
          }),
        },
        artifact: {
          list: async () => [
            {
              artifactId: "art-studio-1",
              versionId: "ver-1",
              title: "Refit Executive Brief",
              format: "pdf",
              createdAt: now,
              sizeBytes: 3200,
              status: "ready",
              verification: "passed",
            },
          ],
          open: async () => ({ opened: true }),
        },
        workStudio: {
          load: async (input: { readonly projectId: string }) =>
            buildState(input.projectId),
          apply: async (input: {
            readonly projectId: string;
            readonly edits: readonly { readonly value: number }[];
          }) => {
            history.push(appliedHours);
            appliedHours = Number(input.edits[0]?.value ?? appliedHours);
            return buildState(input.projectId);
          },
          undo: async (input: { readonly projectId: string }) => {
            const prev = history.pop();
            if (prev !== undefined) appliedHours = prev;
            return buildState(input.projectId);
          },
          reload: async (input: { readonly projectId: string }) =>
            buildState(input.projectId),
          regenerate: async (input: { readonly projectId: string }) =>
            buildState(input.projectId),
        },
      },
    });
  });

  await page.goto("/");
  await openWorkStudio(page);
  const studio = page.getByTestId("work-studio");
  await expect(studio).toBeVisible();
  await expect(studio).toContainText("Refit-Costs.xlsx");
  await expect(studio).toContainText("72 h");
  await expect(studio).toContainText("£3,350.00");
  await page.getByTestId("work-studio-tab-sources").click();
  await expect(page.getByTestId("work-studio-stale-badge")).toHaveText(
    "Current",
  );
  await page.getByTestId("work-studio-tab-overview").click();

  // Move B2 slider 47 -> 55 and Apply
  const slider = page.getByTestId("work-studio-control-B2");
  await slider.fill("55");
  await page.getByTestId("work-studio-apply").click();
  await expect(studio).toContainText("80 h");
  await expect(studio).toContainText("£3,750.00");

  // Inspect XML export tab
  await page.getByTestId("work-studio-tab-xml").click();
  await expect(page.getByTestId("work-studio-xml-code")).toContainText(
    '<cell ref="B2" column="Hours">55</cell>',
  );

  // Sources becomes Update available
  await page.getByTestId("work-studio-tab-sources").click();
  await expect(page.getByTestId("work-studio-stale-badge")).toHaveText(
    "Update available",
  );

  // Compare toggle & Undo back to 47
  await page.getByTestId("work-studio-tab-overview").click();
  await page.getByTestId("work-studio-compare").click();
  await expect(page.getByTestId("work-studio-compare-panel")).toContainText(
    "Baseline rev 1 vs Current rev 2",
  );
  await expect(page.getByTestId("work-studio-compare-panel")).toContainText(
    "47 → 55",
  );
  await page.getByTestId("work-studio-undo").click();
  await expect(studio).toContainText("72 h");
  await page.getByTestId("work-studio-tab-sources").click();
  await expect(page.getByTestId("work-studio-stale-badge")).toHaveText(
    "Current",
  );
});

test("5. Interactive tables cap/filter/select to composer and teyrin-answer renders typed card with raw toggle", async ({
  page,
}) => {
  const tableRows = Array.from(
    { length: 28 },
    (_, i) => `| Team ${i + 1} | ${100 + i} hrs |`,
  ).join("\n");
  const structuredJson = JSON.stringify(
    {
      kind: "Budget Snapshot",
      title: "Delivery Forecast",
      status: "On track",
      summary: "Planned capacity covers build and review with 8 hours spare.",
      metrics: [
        { label: "Total hours", value: "72 / 80 h", delta: "8 h spare" },
        { label: "Estimated cost", value: "£3,630" },
      ],
      steps: ["Confirm milestone dates", "Freeze scope before Friday"],
      citations: ["Delivery.xlsx"],
    },
    null,
    2,
  );
  const content = [
    "| Team | Allocation |",
    "| --- | ---: |",
    tableRows,
    "",
    "```teyrin-answer",
    structuredJson,
    "```",
  ].join("\n");

  await page.addInitScript((assistantContent) => {
    const conv = {
      id: "conv-interactive-1",
      title: "Interactive Outputs",
      pinned: false,
      updatedAt: "2026-12-15T12:00:00.000Z",
      messages: [
        { role: "user", content: "Show allocation and summary." },
        { role: "assistant", content: assistantContent },
      ],
      runs: [],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
        },
      },
    });
  }, content);

  await page.goto("/");
  await page
    .getByRole("button", { name: "Interactive Outputs", exact: true })
    .click();

  const reply = page.locator(".msg--assistant").last();
  await expect(reply.getByTestId("table-expand-btn")).toContainText(
    "Show all 28 rows",
  );
  await expect(reply.locator(".md-table tbody tr")).toHaveCount(25);
  await reply.getByTestId("table-expand-btn").click();
  await expect(reply.locator(".md-table tbody tr")).toHaveCount(28);

  // Filter table rows and select a cell to populate composer
  await reply.getByTestId("table-filter-input").fill("Team 12");
  await expect(reply.locator(".md-table tbody tr")).toHaveCount(1);
  const cell = reply.getByTestId("table-cell-11-1");
  await cell.click();
  await expect(cell).toHaveAttribute("data-selected", "true");
  await reply.getByTestId("table-ask-selection-btn").click();
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(/111 hrs/u);

  // Structured teyrin-answer card + raw toggle
  const card = reply.getByTestId("structured-answer-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Delivery Forecast");
  await expect(card).toContainText("£3,630");
  await expect(card).toContainText("Freeze scope before Friday");
  await card.getByTestId("structured-answer-raw-toggle").click();
  await expect(card).toContainText('"title": "Delivery Forecast"');
  await card.getByTestId("structured-answer-raw-toggle").click();
  await expect(card).toContainText("Freeze scope before Friday");
});

test("6. Work Studio bar fills/persistent filters/XML tree, interactive chart/table selection source IDs, live answer assumptions, and editable Mermaid", async ({
  page,
}) => {
  const tableRows = Array.from(
    { length: 28 },
    (_, i) => `| Team ${i + 1} | ${100 + i} hrs |`,
  ).join("\n");
  const richAnswerJson = JSON.stringify(
    {
      version: 1,
      kind: "Budget Model",
      title: "Live Capacity & Spend",
      status: "Active",
      summary: "Adjust planned hours to preview total spend.",
      assumptions: [
        {
          id: "hours",
          label: "Planned hours",
          value: 40,
          min: 20,
          max: 80,
          step: 5,
          unit: "h",
        },
      ],
      calculations: [
        {
          id: "total",
          label: "Projected cost",
          baseValue: 0,
          currency: "£",
          weights: { hours: 50 },
        },
      ],
      chart: {
        title: "Quarter comparison",
        categories: ["Q1", "Q2"],
        series: [{ name: "Spend", values: [2000, -450], currency: "£" }],
      },
      evidence: [
        {
          title: "Rate schedule extract",
          source: "Refit-Costs.xlsx",
          excerpt: "Standard site contractor rate is £50/h.",
        },
      ],
      revisions: [
        { revision: 1, label: "Baseline", summary: "Initial 40h estimate." },
        {
          revision: 2,
          label: "Reviewed",
          summary: "Updated contingency notes.",
        },
      ],
    },
    null,
    2,
  );
  const assistantContent = [
    "| Team | Allocation |",
    "| --- | ---: |",
    tableRows,
    "",
    "```teyrin-answer",
    richAnswerJson,
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Draft] --> B[Verify]",
    "```",
  ].join("\n");

  await page.addInitScript((content) => {
    const now = "2026-12-16T10:00:00.000Z";
    const conv = {
      id: "conv-rich-6",
      title: "Rich Interactive View",
      pinned: false,
      updatedAt: now,
      messages: [
        { role: "user", content: "Show interactive model and workflow." },
        { role: "assistant", content },
      ],
      runs: [],
    };
    const studioPayload = {
      schemaVersion: 1,
      projectId: "proj-vis",
      projectName: "Visual Check Project",
      empty: false,
      hasSpreadsheet: true,
      sources: [
        {
          fileId: "file-vis",
          displayName: "Site-Ledger.xlsx",
          format: "xlsx",
          mediaType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          contentHash: "11223344aabbccdd",
        },
      ],
      selectedSourceFileId: "file-vis",
      selectedSheetName: "Ledger",
      sheets: [
        {
          name: "Ledger",
          formulaCount: 1,
          columns: [
            {
              index: 0,
              name: "Phase",
              kind: "text",
              hasNegative: false,
              nonEmptyCount: 2,
              missingCount: 0,
            },
            {
              index: 1,
              name: "Hours",
              kind: "number",
              hasNegative: false,
              nonEmptyCount: 2,
              missingCount: 0,
              unit: "h",
            },
          ],
          rows: [
            [
              {
                col: 1,
                row: 1,
                ref: "A1",
                raw: "Phase",
                computed: "Phase",
                editable: false,
                missing: false,
              },
              {
                col: 2,
                row: 1,
                ref: "B1",
                raw: "Hours",
                computed: "Hours",
                editable: false,
                missing: false,
              },
            ],
            [
              {
                col: 1,
                row: 2,
                ref: "A2",
                raw: "Site",
                computed: "Site",
                editable: false,
                missing: false,
              },
              {
                col: 2,
                row: 2,
                ref: "B2",
                raw: 47,
                computed: 47,
                editable: true,
                missing: false,
                unit: "h",
                formula: "SUM(D2:E2)",
              },
            ],
            [
              {
                col: 1,
                row: 3,
                ref: "A3",
                raw: "Design",
                computed: "Design",
                editable: false,
                missing: false,
              },
              {
                col: 2,
                row: 3,
                ref: "B3",
                raw: 25,
                computed: 25,
                editable: false,
                missing: false,
                unit: "h",
              },
            ],
          ],
        },
      ],
      editableControls: [
        {
          cellRef: "B2",
          label: "Site · Hours",
          value: 47,
          min: 10,
          max: 80,
          step: 1,
          unit: "h",
        },
      ],
      metrics: [
        {
          id: "total_hours",
          label: "Total hours",
          value: 72,
          numericValue: 72,
          formattedValue: "72 h",
          unit: "h",
          sourceRef: "Ledger!B4",
        },
      ],
      chart: {
        title: "Hours by phase",
        categories: ["Site", "Design"],
        series: [{ name: "Hours", values: [47, 25], unit: "h" }],
      },
      xmlPreview: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<workstudio project="Visual Check Project" revision="1">',
        '  <metric id="total_hours">72</metric>',
        "</workstudio>",
      ].join("\n"),
      revisions: [],
      currentRevision: 1,
      publishedRevision: 1,
      dependencies: [],
      sourceModifiedExternally: false,
      nonSpreadsheetFiles: [],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
        },
        project: {
          getCatalogue: async () => ({
            revision: 1,
            selectedProjectId: "proj-vis",
            projects: [
              {
                id: "proj-vis",
                name: "Visual Check Project",
                status: "active",
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
          getSettings: async () => ({
            projectId: "proj-vis",
            instructions: "",
            linkedFiles: [],
            linkedFolders: [],
          }),
        },
        workStudio: {
          load: async () => studioPayload,
        },
      },
    });
  }, assistantContent);

  await page.goto("/");
  await page
    .getByRole("button", { name: "Rich Interactive View", exact: true })
    .click();
  const reply = page.locator(".msg--assistant").last();

  // 1) Interactive chat table: filter -> toggle Chart -> keep filter -> toggle Table -> cell selection keeps row ID
  await reply.getByTestId("table-filter-input").fill("Team 12");
  await reply.getByTestId("table-view-chart-btn").click();
  const inlineChart = reply.getByTestId("table-inline-chart");
  await expect(inlineChart).toBeVisible();
  await expect(inlineChart).toContainText("Team 12");
  await reply.getByTestId("table-view-table-btn").click();
  await expect(reply.getByTestId("table-filter-input")).toHaveValue("Team 12");
  await reply.getByTestId("table-cell-11-1").click();
  await reply.getByTestId("table-ask-selection-btn").click();
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(
    /Team 12.*111 hrs/u,
  );

  // 2) Live teyrin-answer assumption slider, linked calculation, chart, evidence, revisions & regenerate
  const card = reply.getByTestId("structured-answer-card");
  await expect(card.getByTestId("structured-answer-calc-total")).toContainText(
    "£2,000.00",
  );
  await card.getByTestId("structured-answer-assumption-hours").fill("60");
  await expect(card.getByTestId("structured-answer-calc-total")).toContainText(
    "£3,000.00",
  );
  await card.locator("details summary").first().click();
  await expect(card.getByTestId("structured-answer-evidence")).toContainText(
    "£50/h",
  );
  await card.getByTestId("structured-answer-revision-select").selectOption("1");
  await expect(card.getByTestId("structured-answer-revisions")).toContainText(
    "Initial 40h estimate.",
  );
  await card.getByTestId("structured-answer-regenerate").click();
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(
    /Regenerate and update/u,
  );

  // 3) Editable Mermaid diagram live re-parse & Reset
  const mermaid = reply.getByTestId("mermaid-block");
  await mermaid.getByTestId("mermaid-edit-btn").click();
  await mermaid
    .getByTestId("mermaid-editor-textarea")
    .fill("flowchart LR\n  A[Start] --> B[Approved]");
  await expect(mermaid.locator("svg")).toContainText("Approved");
  await mermaid.getByTestId("mermaid-reset-btn").click();
  await expect(mermaid.locator("svg")).toContainText("Verify");

  // 4) Work Studio CSS visible bar fills, persistent table filter across tabs, & XML Tree/Source
  await openWorkStudio(page);
  const barFill = page.getByTestId("work-studio-bar-fill").first();
  await expect(barFill).toBeVisible();
  const box = await barFill.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThan(20);
  expect(box!.height).toBeGreaterThanOrEqual(8);
  const bg = await barFill.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(bg).not.toBe("rgba(0, 0, 0, 0)");

  await page.getByTestId("work-studio-tab-table").click();
  await page.getByTestId("work-studio-table-filter").fill("Site");
  await page
    .getByTestId("work-studio-table")
    .locator("td", { hasText: "47 h" })
    .click();
  await expect(page.getByTestId("work-studio-cell-inspector")).toContainText(
    "SUM(D2:E2)",
  );
  await page.getByTestId("work-studio-tab-overview").click();
  await page.getByTestId("work-studio-tab-table").click();
  await expect(page.getByTestId("work-studio-table-filter")).toHaveValue(
    "Site",
  );

  await page.getByTestId("work-studio-tab-xml").click();
  await page.getByTestId("work-studio-xml-mode-tree").click();
  await expect(page.getByTestId("work-studio-xml-tree")).toContainText(
    "<workstudio>",
  );
  await page.getByTestId("work-studio-xml-mode-source").click();
  await expect(page.getByTestId("work-studio-xml-code")).toContainText(
    "<metric",
  );
});
