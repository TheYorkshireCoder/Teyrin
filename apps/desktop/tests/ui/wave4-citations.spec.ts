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

test("groups adjacent inline citations into sleek domain pills after punctuation and renders editorial bento photo galleries", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const now = "2026-12-29T12:00:00.000Z";
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const makeImg = (index: number) => ({
      alt: `Alnwick photo ${index}`,
      attribution: "Wikimedia Commons",
      dataUrl: tinyPng,
      sourceTitle: `Alnwick Castle view ${index}`,
      sourceUrl: `https://en.wikipedia.org/wiki/Alnwick_Castle#${index}`,
      url: `https://upload.wikimedia.org/wikipedia/commons/a/a${index}/Alnwick_${index}.jpg`,
    });

    const conv = {
      id: "conv-bento-cites",
      messages: [
        {
          content: "Can dogs go to Alnwick Castle?",
          id: "m-u-1",
          role: "user",
        },
        {
          content: [
            "Dogs on leads are welcome in the castle grounds [[cite:1]] [[cite:2]] [[cite:3]]. Nearby walks are also easy to reach [[cite:1]] [[cite:1]].",
            "",
            "```teyrin-gallery",
            JSON.stringify({
              images: [
                makeImg(1),
                makeImg(2),
                makeImg(3),
                makeImg(4),
                makeImg(5),
              ],
              schemaVersion: 1,
              title: "Alnwick Castle",
            }),
            "```",
            "",
            "```teyrin-gallery",
            JSON.stringify({
              images: [makeImg(1), makeImg(2), makeImg(3)],
              schemaVersion: 1,
              title: "Three photo bento",
            }),
            "```",
            "",
            "```teyrin-gallery",
            JSON.stringify({
              images: [makeImg(1), makeImg(2)],
              schemaVersion: 1,
              title: "Pair layout",
            }),
            "```",
            "",
            "```teyrin-gallery",
            JSON.stringify({
              images: [makeImg(1)],
              schemaVersion: 1,
              title: "Single photo",
            }),
            "```",
          ].join("\n"),
          id: "m-a-1",
          role: "assistant",
          runId: "run-bento-1",
        },
      ],
      pinned: false,
      runs: [
        {
          assistantMessageId: "m-a-1",
          attemptId: "att-bento-1",
          citations: [
            {
              classification: "public",
              locator: "https://www.alnwickcastle.com/visit/dogs",
              sourceId: "cite-1",
              title: "Alnwick Castle Dogs Policy",
            },
            {
              classification: "public",
              locator: "https://www.visitnorthumberland.com/alnwick-castle",
              sourceId: "cite-2",
              title: "Visit Northumberland",
            },
            {
              classification: "public",
              locator: "https://www.dogfriendly.co.uk/northumberland",
              sourceId: "cite-3",
              title: "Dog Friendly UK",
            },
          ],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-bento-1",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "m-u-1",
        },
      ],
      title: "Alnwick Castle dogs",
      updatedAt: now,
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

  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Alnwick Castle dogs" })
    .click();

  // Adjacent citations collapse into ONE subtle domain pill (+2) and duplicate collapses without +N.
  const chips = page.locator(".md-cite-chip");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveText("alnwickcastle.com +2");
  await expect(chips.nth(0)).toHaveAttribute(
    "aria-label",
    /Alnwick Castle Dogs Policy.*Visit Northumberland.*Dog Friendly UK/u,
  );
  await expect(chips.nth(1)).toHaveText("alnwickcastle.com");

  // Punctuation sits flush before the pill with no stray space before `.`.
  const paragraphText = await page.locator(".md-paragraph").first().innerText();
  expect(paragraphText).toContain("castle grounds.");
  expect(paragraphText).not.toContain("grounds .");

  // Clicking the grouped pill opens Sources pane listing all sources.
  await chips.nth(0).click();
  const sources = page.locator('.split-pane[data-kind="sources"]');
  await expect(sources).toBeVisible();
  await expect(sources).toContainText("Alnwick Castle Dogs Policy");
  await expect(sources).toContainText("Visit Northumberland");
  await page.keyboard.press("Escape");

  // 5-photo gallery renders 3-tile editorial bento (1 large left + 2 stacked right) with +2 badge on tile 3.
  const bentoGallery = page
    .locator('.gallery-card[data-gallery-layout="bento"]')
    .first();
  await expect(bentoGallery).toBeVisible();
  const bentoTiles = bentoGallery.locator(
    ".gallery-card__grid .gallery-card__tile",
  );
  await expect(bentoTiles).toHaveCount(3);
  await expect(bentoGallery.getByTestId("gallery-overflow-badge")).toHaveText(
    "+2",
  );

  const [heroBox, topRightBox, bottomRightBox] = await Promise.all([
    bentoTiles.nth(0).boundingBox(),
    bentoTiles.nth(1).boundingBox(),
    bentoTiles.nth(2).boundingBox(),
  ]);
  expect(heroBox).not.toBeNull();
  expect(topRightBox).not.toBeNull();
  expect(bottomRightBox).not.toBeNull();
  expect(heroBox!.x).toBeLessThan(topRightBox!.x);
  expect(heroBox!.width).toBeGreaterThan(topRightBox!.width);
  expect(heroBox!.height).toBeGreaterThan(topRightBox!.height * 1.5);
  expect(bottomRightBox!.y).toBeGreaterThan(topRightBox!.y);

  // Clicking the +2 tile expands to reveal the remaining 2 photos and offers "Show fewer".
  await bentoGallery.getByTestId("gallery-overflow-btn").click();
  await expect(bentoGallery.getByTestId("gallery-extra-grid")).toBeVisible();
  await expect(bentoGallery.locator(".gallery-card__img")).toHaveCount(5);
  await expect(bentoGallery.getByTestId("gallery-overflow-badge")).toHaveCount(
    0,
  );

  await bentoGallery.getByTestId("gallery-collapse-btn").click();
  await expect(bentoGallery.getByTestId("gallery-overflow-badge")).toHaveText(
    "+2",
  );
  await expect(bentoGallery.locator(".gallery-card__img")).toHaveCount(3);

  // 3-photo gallery renders the same 3-tile editorial bento with NO +N badge.
  const threeGallery = page
    .locator('.gallery-card[data-gallery-layout="bento"]')
    .nth(1);
  await expect(threeGallery).toBeVisible();
  await expect(
    threeGallery.locator(".gallery-card__grid .gallery-card__tile"),
  ).toHaveCount(3);
  await expect(threeGallery.getByTestId("gallery-overflow-badge")).toHaveCount(
    0,
  );

  // 2-photo gallery renders a graceful side-by-side pair.
  const pairGallery = page.locator('.gallery-card[data-gallery-layout="pair"]');
  await expect(pairGallery).toBeVisible();
  const pairTiles = pairGallery.locator(".gallery-card__tile");
  await expect(pairTiles).toHaveCount(2);
  const [pairLeft, pairRight] = await Promise.all([
    pairTiles.nth(0).boundingBox(),
    pairTiles.nth(1).boundingBox(),
  ]);
  expect(pairLeft).not.toBeNull();
  expect(pairRight).not.toBeNull();
  expect(pairLeft!.x).toBeLessThan(pairRight!.x);
  expect(Math.abs(pairLeft!.y - pairRight!.y)).toBeLessThan(4);

  // 1-photo gallery renders a graceful full-width single hero.
  const singleGallery = page.locator(
    '.gallery-card[data-gallery-layout="single"]',
  );
  await expect(singleGallery).toBeVisible();
  await expect(singleGallery.locator(".gallery-card__tile")).toHaveCount(1);
});

test("Smaller Point #7: MarkdownContent strips placeholder [[source:ID]] and unverified [[source:tag]] outside fenced code blocks while keeping verified citations and code literals intact", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const conv = {
      id: "conv-strip-source-id",
      messages: [
        {
          content: "Is Cragside open tomorrow?",
          id: "m-user-strip",
          role: "user",
        },
        {
          content: [
            "Cragside opens at 10am [[source:ID]] and dogs on leads are welcome [[source:web_nt_1]] [[source:hallucinated_tag]].",
            "",
            "Inline `[[source:ID]]` stays visible.",
            "",
            "```md",
            "Code block [[source:ID]] literal",
            "```",
          ].join("\n"),
          id: "m-asst-strip",
          role: "assistant",
          runId: "run-strip-1",
        },
      ],
      pinned: false,
      runs: [
        {
          assistantMessageId: "m-asst-strip",
          attemptId: "att-strip-1",
          citations: [
            {
              checksum: "sha_nt_1",
              classification: "public",
              locator:
                "https://www.nationaltrust.org.uk/visit/north-east/cragside",
              sourceId: "web_nt_1",
              title: "Cragside | National Trust",
              versionId: "web_nt_1.v1",
            },
          ],
          partialText: "",
          partialTextTruncated: false,
          runId: "run-strip-1",
          status: "completed",
          unavailableSourceCount: 0,
          userMessageId: "m-user-strip",
        },
      ],
      title: "Cragside hours",
      updatedAt: "2026-12-29T16:00:00.000Z",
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

  await page.goto("/");
  await page
    .getByRole("button", { exact: true, name: "Cragside hours" })
    .click();

  const firstParagraph = page.locator(".md-paragraph").first();
  await expect(firstParagraph).toContainText(
    "Cragside opens at 10am and dogs on leads are welcome",
  );
  await expect(firstParagraph).not.toContainText("[[source:ID]]");
  await expect(firstParagraph).not.toContainText("hallucinated_tag");
  await expect(page.locator(".md-cite-chip")).toContainText(
    "nationaltrust.org.uk",
  );
  await expect(page.locator(".md-inline-code")).toHaveText("[[source:ID]]");
  await expect(page.locator("pre")).toContainText(
    "Code block [[source:ID]] literal",
  );
});
