import { expect, test, type Page } from "@playwright/test";

const PAGE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const cell = (column: number, text: string, more: object = {}) => ({
  column,
  kind: "text",
  style: 0,
  text,
  ...more,
});
const sheet = (name: string, rows: object[]) => ({
  charts: [],
  columns: [120, 90],
  frozenColumns: 0,
  frozenRows: 1,
  gridLines: true,
  moreColumns: 0,
  moreRows: 40,
  name,
  rows,
  styles: [{}, { bold: true, fill: "14213D", color: "FFFFFF" }],
});
const WORKBOOK = {
  contractVersion: 1,
  sheets: [
    sheet("Costs", [
      {
        cells: [cell(1, "Line", { style: 1 }), cell(2, "Cost", { style: 1 })],
        height: 24,
        row: 1,
      },
      {
        cells: [
          cell(1, "<img src=x onerror=alert(1)>"),
          cell(2, "£300", {
            formula: "SUM(B5:B9)",
            kind: "number",
            value: 300,
          }),
        ],
        height: 20,
        row: 2,
      },
    ]),
    sheet("Notes", [{ cells: [cell(1, "Second sheet")], height: 20, row: 1 }]),
  ],
};

async function openChat(
  page: Page,
  format: string,
  bridge: { pages?: number; text?: string; workbook?: unknown },
) {
  await page.addInitScript(
    ({ bridge, format, png }) => {
      const fileName = `Budget.${format}`;
      const conversation = {
        id: "c",
        messages: [
          { content: "Make it", id: "u", role: "user" },
          { content: "Here it is.", id: "a", role: "assistant", runId: "r" },
        ],
        pinned: false,
        runs: [
          {
            artifacts: [
              {
                artifactId: "file-1",
                createdAt: "2026-12-01T10:00:00.000Z",
                format,
                sizeBytes: 2048,
                status: "ready",
                title: "Budget",
                verification: "passed",
                versionId: "v1",
              },
            ],
            assistantMessageId: "a",
            attemptId: "t",
            citations: [],
            partialText: "",
            partialTextTruncated: false,
            runId: "r",
            status: "completed",
            unavailableSourceCount: 0,
            userMessageId: "u",
          },
        ],
        title: "Budget chat",
        updatedAt: new Date().toISOString(),
      };
      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          artifact: {
            open: async () => ({ status: "opened" }),
            preview: async (id: string) => ({
              artifactId: id,
              fileName,
              kind: "structured",
              mimeType: "text/plain",
              ...(bridge.text ? { previewText: bridge.text } : {}),
            }),
            save: async () => ({ status: "saved" }),
            workbook: async () => bridge.workbook ?? null,
          },
          artifacts: {
            listPreviewPages: async () =>
              Array.from({ length: bridge.pages ?? 0 }, (_, index) => ({
                dataUrl: png,
                page: index + 1,
              })),
          },
          chat: {
            getConversation: async () => conversation,
            listConversations: async () => [conversation],
          },
        },
      });
    },
    { bridge, format, png: PAGE_PNG },
  );
  await page.goto("/");
  await page.locator(".sidebar__chat-btn", { hasText: "Budget chat" }).click();
}

test("a spreadsheet opens as a live sheet: formulas appear only when a cell is chosen", async ({
  page,
}) => {
  await openChat(page, "xlsx", { pages: 2, workbook: WORKBOOK });
  await page
    .getByTestId("artifact-preview-strip")
    .getByRole("button")
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: "Preview Budget.xlsx" });
  const grid = dialog.getByTestId("sheet-view");
  await expect(grid).toBeVisible();
  await expect(grid).not.toContainText("SUM(");

  await grid.locator('[data-cell="B2"]').click();
  await expect(grid.getByTestId("sheet-formula")).toHaveText("=SUM(B5:B9)");
  await page.keyboard.press("ArrowLeft");
  await expect(grid.getByTestId("sheet-formula")).toHaveText(
    "<img src=x onerror=alert(1)>",
  );
  await expect(grid.locator("table img")).toHaveCount(0);
  await expect(grid).toContainText("40 more rows");

  await grid.getByRole("tab", { name: "Notes" }).click();
  await expect(grid.locator('[data-cell="A1"]')).toHaveText("Second sheet");
});

test("zoom really enlarges the page and the panel scrolls to it", async ({
  page,
}) => {
  await openChat(page, "docx", { pages: 3 });
  await page
    .getByTestId("artifact-preview-strip")
    .getByRole("button")
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: "Preview Budget.docx" });
  const picture = dialog.getByRole("img", { name: "Page 1 of Budget.docx" });
  const before = (await picture.boundingBox())!.width;
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  await expect(dialog.getByRole("button", { name: "Reset zoom" })).toHaveText(
    "125%",
  );
  expect((await picture.boundingBox())!.width).toBeGreaterThan(before * 1.2);
  await picture.click();
  await expect(dialog.getByRole("button", { name: "Reset zoom" })).toHaveText(
    "100%",
  );
  await picture.click();
  expect((await picture.boundingBox())!.width).toBeGreaterThan(before * 1.9);
  await dialog.getByRole("button", { name: "Next page" }).click();
  await expect(dialog).toContainText("Page 2 of 3");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a Markdown file reads as a document, with its source one click away", async ({
  page,
}) => {
  await openChat(page, "md", {
    text: "# Site notes\n\nThe **steel** arrives.",
  });
  await page.getByTestId("artifact-peek").getByRole("button").click();
  const dialog = page.getByRole("dialog", { name: "Preview Budget.md" });
  await expect(
    dialog.getByRole("heading", { name: "Site notes" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Source" }).click();
  await expect(dialog).toContainText("**steel**");
});
