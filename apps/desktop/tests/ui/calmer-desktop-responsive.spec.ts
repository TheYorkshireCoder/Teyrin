import { expect, test } from "@playwright/test";

import { openWorkStudio } from "./go-to.js";

function mockCalmerDesktopBridge() {
  const now = "2026-12-20T12:00:00.000Z";
  let selectedProjectId = "proj-calm";
  let appliedHours = 47;
  const undoStack: number[] = [];
  const redoStack: number[] = [];
  const redoCalls: number[] = [];

  const projects = [
    {
      createdAt: now,
      defaultFolder: "/tmp/calm-demo",
      description: "Responsive and persistent Work Studio fixture",
      icon: "folder",
      id: "proj-calm",
      name: "Roadmap Demo",
      status: "active",
      updatedAt: now,
    },
  ];

  function buildState(projectId: string) {
    const rev = 1 + undoStack.length;
    const totalHours = appliedHours + 25;
    const totalCost = 1045 + appliedHours * 55;
    return {
      schemaVersion: 1,
      projectId,
      projectName: "Roadmap Demo",
      empty: false,
      hasSpreadsheet: true,
      currentRevision: rev,
      publishedRevision: 1,
      redoAvailable: redoStack.length > 0,
      lastExportErrors:
        rev > 1 ? { pdf: "Simulated renderer timeout" } : undefined,
      selectedSourceFileId: "file-wb-1",
      selectedSheetName: "Plan",
      sources: [
        {
          fileId: "file-wb-1",
          displayName: "Roadmap-Fixture.xlsx",
          format: "xlsx",
          mediaType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          contentHash: `hash-${appliedHours}`,
        },
      ],
      sheets: [
        {
          name: "Plan",
          columns: [
            { index: 0, kind: "text", name: "Workstream" },
            { index: 1, kind: "number", name: "Hours" },
            { index: 2, kind: "currency", name: "Cost" },
          ],
          rows: [
            [
              { ref: "A1", value: "Workstream", computed: "Workstream" },
              { ref: "B1", value: "Hours", computed: "Hours" },
              { ref: "C1", value: "Cost", computed: "Cost" },
            ],
            [
              { ref: "A2", value: "Discovery", computed: "Discovery" },
              { ref: "B2", value: 25, computed: 25, unit: "h" },
              { ref: "C2", value: 1045, computed: 1045, currency: "£" },
            ],
            [
              { ref: "A3", value: "Build", computed: "Build" },
              {
                ref: "B3",
                value: appliedHours,
                computed: appliedHours,
                unit: "h",
              },
              {
                ref: "C3",
                value: appliedHours * 55,
                computed: appliedHours * 55,
                currency: "£",
              },
            ],
            [
              { ref: "A4", value: "Total", computed: "Total" },
              {
                ref: "B4",
                formula: "SUM(B2:B3)",
                value: totalHours,
                computed: totalHours,
                unit: "h",
              },
              {
                ref: "C4",
                formula: "SUM(C2:C3)",
                value: totalCost,
                computed: totalCost,
                currency: "£",
              },
            ],
          ],
        },
      ],
      chart: {
        categories: ["Discovery", "Build"],
        series: [{ name: "Hours", unit: "h", values: [25, appliedHours] }],
        title: "Workstream Hours",
      },
      editableControls: [
        {
          cellRef: "B3",
          label: "Build hours",
          min: 10,
          max: 100,
          step: 1,
          value: appliedHours,
          unit: "h",
        },
      ],
      metrics: [
        {
          id: "total_hours",
          label: "Total hours",
          numericValue: totalHours,
          formattedValue: `${totalHours} h`,
          sourceRef: "Plan!B4",
        },
        {
          id: "total_cost",
          label: "Total cost",
          numericValue: totalCost,
          formattedValue: `£${totalCost.toLocaleString("en-GB", { minimumFractionDigits: 2 })}`,
          sourceRef: "Plan!C4",
        },
      ],
      revisions: undoStack.map((prev, idx) => ({
        revisionId: idx + 2,
        appliedAt: now,
        summary: `Changed Build from ${prev}`,
      })),
      dependencies: [
        {
          id: "art:pdf",
          kind: "deliverable",
          artifactId: "art-pdf-1",
          format: "pdf",
          label: "Summary Brief PDF",
          revisionId: 1,
          stale: rev > 1,
        },
      ],
      sourceModifiedExternally: false,
      nonSpreadsheetFiles: [],
      xmlPreview: `<plan><hours>${totalHours}</hours></plan>`,
    };
  }

  (window as unknown as Record<string, unknown>).__calmProbes = () => ({
    appliedHours,
    redoCalls: redoCalls.length,
  });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      chat: { listConversations: async () => [] },
      project: {
        getCatalogue: async () => ({
          revision: 1,
          selectedProjectId,
          projects,
        }),
        selectProject: async (projectId: string) => {
          selectedProjectId = projectId;
          return { revision: 2, selectedProjectId, projects };
        },
        getSettings: async (projectId: string) => ({
          projectId,
          instructions: "",
          linkedFiles: [],
          linkedFolders: [],
        }),
      },
      artifact: {
        list: async () => [],
        open: async () => ({ opened: true }),
      },
      workStudio: {
        load: async (input: { readonly projectId: string }) =>
          buildState(input.projectId),
        apply: async (input: {
          readonly projectId: string;
          readonly edits: readonly { readonly value: number }[];
        }) => {
          undoStack.push(appliedHours);
          redoStack.length = 0;
          appliedHours = Number(input.edits[0]?.value ?? appliedHours);
          return buildState(input.projectId);
        },
        undo: async (input: { readonly projectId: string }) => {
          const prev = undoStack.pop();
          if (prev !== undefined) {
            redoStack.push(appliedHours);
            appliedHours = prev;
          }
          return buildState(input.projectId);
        },
        redo: async (input: { readonly projectId: string }) => {
          redoCalls.push(1);
          const next = redoStack.pop();
          if (next !== undefined) {
            undoStack.push(appliedHours);
            appliedHours = next;
          }
          return buildState(input.projectId);
        },
        reload: async (input: { readonly projectId: string }) =>
          buildState(input.projectId),
        regenerate: async (input: { readonly projectId: string }) =>
          buildState(input.projectId),
      },
    },
  });
}

test("calmer desktop stays overflow-free across 800/960/1280/1440 widths, dark/light themes, and reduced motion", async ({
  page,
}) => {
  await page.emulateMedia({
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  await page.addInitScript(mockCalmerDesktopBridge);
  await page.goto("/");

  for (const width of [800, 960, 1280, 1440]) {
    await page.setViewportSize({ height: 800, width });
    await expect(
      page.getByRole("button", { name: "Projects", exact: true }),
    ).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(
      overflow,
      `horizontal overflow at width ${width}`,
    ).toBeLessThanOrEqual(1);
  }

  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ height: 800, width: 1280 });
  const darkOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(darkOverflow).toBeLessThanOrEqual(1);
});

test("Work Studio persists interactive tab/filter/reset state across reload and supports Undo/Redo + export error disclosure", async ({
  page,
}) => {
  await page.addInitScript(mockCalmerDesktopBridge);
  await page.goto("/");
  await openWorkStudio(page);

  const studio = page.getByTestId("work-studio");
  await expect(studio).toBeVisible();

  // Apply edit 47 -> 55, verify export error banner shows stale notice, then Undo -> Redo.
  await page.getByTestId("work-studio-control-B3").fill("55");
  await page.getByTestId("work-studio-apply").click();
  await expect(studio).toContainText("80 h");
  await expect(page.getByTestId("work-studio-export-errors")).toContainText(
    "Simulated renderer timeout",
  );

  await page.getByTestId("work-studio-undo").click();
  await expect(studio).toContainText("72 h");
  const redoBtn = page.getByTestId("work-studio-redo");
  await expect(redoBtn).toBeEnabled();
  await redoBtn.click();
  await expect(studio).toContainText("80 h");

  // Switch to Data & formulas tab and apply filter, then reload page and confirm persistence.
  await page.getByTestId("work-studio-tab-table").click();
  const filter = page.getByTestId("work-studio-table-filter");
  await filter.fill("Discovery");
  await expect(page.getByTestId("work-studio-reset-view")).toBeVisible();

  await page.reload();
  await openWorkStudio(page);

  await expect(page.getByTestId("work-studio-tab-table")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("work-studio-table-filter")).toHaveValue(
    "Discovery",
  );

  // Reset view clears active filter and hides the button.
  await page.getByTestId("work-studio-reset-view").click();
  await expect(page.getByTestId("work-studio-table-filter")).toHaveValue("");
  await expect(page.getByTestId("work-studio-reset-view")).toHaveCount(0);
});

test("Work Studio supports metric and chart drill-to-source, view/full CSV exports, and narrow 800x600 layout", async ({
  page,
}) => {
  await page.setViewportSize({ height: 600, width: 800 });
  await page.addInitScript(mockCalmerDesktopBridge);
  await page.goto("/");
  await openWorkStudio(page);

  await expect(page.getByTestId("work-studio")).toBeVisible();
  const narrowOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(narrowOverflow).toBeLessThanOrEqual(1);

  // Drill from Total hours metric card directly to cell B4 inspector.
  await page.getByTestId("work-studio-metric-btn-total_hours").click();
  await expect(page.getByTestId("work-studio-tab-table")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("work-studio-cell-inspector")).toContainText(
    "B4",
  );
  await expect(page.getByTestId("work-studio-cell-inspector")).toContainText(
    "=SUM(B2:B3)",
  );

  // Export view CSV & full CSV buttons live under the compact Export disclosure menu.
  await page.locator(".work-studio__export-menu > summary").click();
  await expect(page.getByTestId("work-studio-export-view-csv")).toBeVisible();
  await expect(page.getByTestId("work-studio-export-full-csv")).toBeVisible();
  await page.getByTestId("work-studio-export-view-csv").click();
  await page.getByTestId("work-studio-export-full-csv").click();

  // Switch back to Summary & chart and drill from Build chart category into filtered table.
  await page.getByTestId("work-studio-tab-overview").click();
  await page.getByTestId("work-studio-chart-row-1").click();
  await expect(page.getByTestId("work-studio-tab-table")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("work-studio-table-filter")).toHaveValue(
    "Build",
  );
});

test("interactive chart artifact opens sandboxed with Chart/Table toggle, filter, sort, reset, noscript fallback, and zero IPC access", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const chartJson = JSON.stringify({
      datasets: [{ data: [25, 55], label: "Hours" }],
      labels: ["Discovery", "Build"],
      title: "Project Effort",
      type: "bar",
      unit: "h",
    });
    const conv = {
      id: "conv-chart-1",
      messages: [
        { content: "Show effort breakdown", id: "u1", role: "user" },
        {
          content: `Here is the chart:\n\n\`\`\`chart\n${chartJson}\n\`\`\``,
          id: "a1",
          role: "assistant",
          runId: "run-chart-1",
        },
      ],
      pinned: false,
      runs: [
        {
          artifacts: [],
          assistantMessageId: "a1",
          attemptId: "att-chart-1",
          citations: [],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-chart-1",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "u1",
        },
      ],
      title: "Effort Chart",
      updatedAt: "2026-12-20T12:00:00.000Z",
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        artifact: { list: async () => [] },
        chat: {
          getConversation: async () => conv,
          listConversations: async () => [conv],
        },
        project: {
          getCatalogue: async () => ({
            projects: [],
            revision: 1,
            selectedProjectId: null,
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByText("Effort Chart").first().click();
  await page
    .getByRole("button", { name: /Open preview for Project Effort/i })
    .click();

  await expect(page.getByTestId("artifact-export-csv")).toBeVisible();
  const iframeEl = page.locator('iframe[title="Project Effort"]');
  await expect(iframeEl).toHaveAttribute("sandbox", "allow-scripts");
  const srcDoc = (await iframeEl.getAttribute("srcdoc")) ?? "";
  expect(srcDoc).toContain("default-src 'none'");
  expect(srcDoc).toContain("<noscript>");
  expect(srcDoc.includes("window.teyrin")).toBe(false);

  await page.getByTestId("artifact-view-table").click();
  await expect(page.getByTestId("artifact-table-status")).toContainText(
    "2 of 2 rows",
  );
  await page.getByTestId("artifact-table-sort-1").click();
  await expect(
    page.getByTestId("artifact-data-table").locator("thead th").nth(1),
  ).toHaveAttribute("aria-sort", "ascending");
  await page.getByTestId("artifact-table-filter").fill("Build");
  await expect(page.getByTestId("artifact-table-status")).toContainText(
    "1 of 2 rows",
  );
  await page.getByTestId("artifact-table-export-view-csv").click();
  await page.getByTestId("artifact-table-reset").click();
  await expect(page.getByTestId("artifact-table-status")).toContainText(
    "2 of 2 rows",
  );
  await expect(
    page.getByTestId("artifact-data-table").locator("thead th").nth(1),
  ).toHaveAttribute("aria-sort", "none");
});
