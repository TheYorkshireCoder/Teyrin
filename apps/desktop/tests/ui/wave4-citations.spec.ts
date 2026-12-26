import { expect, test } from "@playwright/test";

test("Sources drawer scopes [1] per message, opens workspace-file locators, flags stale files, and restores focus on close", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const now = "2026-12-26T12:00:00.000Z";
    const conv = {
      id: "conv-cite-scope",
      messages: [
        {
          content: "Summarise Harlow quote",
          id: "m-user-1",
          role: "user",
        },
        {
          content: "Harlow quoted £18,400 [[cite:1]].",
          id: "m-asst-1",
          role: "assistant",
          runId: "run-1",
        },
        {
          content: "Summarise Northgate quote",
          id: "m-user-2",
          role: "user",
        },
        {
          content: "Northgate quoted £16,900 [[cite:1]].",
          id: "m-asst-2",
          role: "assistant",
          runId: "run-2",
        },
      ],
      pinned: false,
      runs: [
        {
          assistantMessageId: "m-asst-1",
          attemptId: "att-1",
          citations: [
            {
              checksum: "old_sha",
              classification: "internal",
              locator: "workspace-file://file_harlow#page=2",
              sourceId: "cite-1",
              title: "Harlow Quote, page 2",
              versionId: "file_harlow.r1",
            },
          ],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-1",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "m-user-1",
        },
        {
          assistantMessageId: "m-asst-2",
          attemptId: "att-2",
          citations: [
            {
              checksum: "north_sha",
              classification: "internal",
              locator: "workspace-file://file_northgate#page=1",
              sourceId: "cite-1",
              title: "Northgate Quote, page 1",
              versionId: "file_northgate.r1",
            },
          ],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-2",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "m-user-2",
        },
      ],
      title: "Quote citation scoping",
      updatedAt: now,
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => conv,
          listConversations: async () => [conv],
        },
        files: {
          list: async () => [
            {
              checksum: "new_sha_after_edit",
              createdAt: now,
              destination: "workspace_knowledge",
              displayName: "Harlow.xlsx",
              extractionStatus: "extracted",
              fileId: "file_harlow",
              mediaType:
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              projectId: "proj-q",
              revision: 2,
              sizeBytes: 1200,
              status: "ready",
              updatedAt: now,
            },
            {
              checksum: "north_sha",
              createdAt: now,
              destination: "workspace_knowledge",
              displayName: "Northgate.pdf",
              extractionStatus: "extracted",
              fileId: "file_northgate",
              mediaType: "application/pdf",
              projectId: "proj-q",
              revision: 1,
              sizeBytes: 1200,
              status: "ready",
              updatedAt: now,
            },
          ],
        },
        workStudio: {
          load: async () => ({
            currentRevision: 1,
            dependencies: [],
            editableControls: [],
            empty: false,
            hasSpreadsheet: true,
            metrics: [],
            nonSpreadsheetFiles: [],
            projectId: "proj-q",
            projectName: "Quotes",
            publishedRevision: 1,
            redoAvailable: false,
            revisions: [],
            schemaVersion: 1,
            selectedSourceFileId: "file_harlow",
            sheets: [],
            sourceModifiedExternally: false,
            sources: [
              {
                contentHash: "new_sha_after_edit",
                displayName: "Harlow.xlsx",
                fileId: "file_harlow",
                format: "xlsx",
                mediaType:
                  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              },
            ],
            xmlPreview: "<q/>",
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Quote citation scoping" })
    .click();

  // Click [1] on the first assistant message -> shows Harlow ONLY (stale badge visible).
  const firstChip = page.locator(".md-cite-chip").first();
  await firstChip.click();
  const sources = page.locator('.split-pane[data-kind="sources"]');
  await expect(sources).toBeVisible();
  await expect(sources).toContainText("Harlow Quote, page 2");
  await expect(sources).not.toContainText("Northgate Quote, page 1");
  await expect(sources.locator('[data-selected="true"]')).toHaveCount(1);
  await expect(page.getByTestId("source-stale-badge")).toContainText(
    "File updated since cited",
  );

  // Closing via Escape restores keyboard focus to the triggering citation chip.
  await page.keyboard.press("Escape");
  await expect(sources).toHaveCount(0);
  await expect(firstChip).toBeFocused();

  // Click [1] on the second assistant message -> shows Northgate ONLY (no stale badge).
  const secondChip = page.locator(".md-cite-chip").nth(1);
  await secondChip.click();
  await expect(sources).toContainText("Northgate Quote, page 1");
  await expect(sources).not.toContainText("Harlow Quote, page 2");
  await expect(page.getByTestId("source-stale-badge")).toHaveCount(0);
  await expect(page.getByTestId("source-open-file")).toBeVisible();

  // Clicking "Open source" on a tabular file switches straight into Work Studio.
  await page.keyboard.press("Escape");
  await firstChip.click();
  await page.getByTestId("source-open-file").click();
  await expect(page.getByTestId("work-studio")).toBeVisible();
});
