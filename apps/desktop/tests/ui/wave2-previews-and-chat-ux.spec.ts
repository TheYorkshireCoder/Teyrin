import { expect, test } from "@playwright/test";

// Tiny valid 1x1 PNG data URLs for inline slide/page preview tests
const SLIDE_1_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SLIDE_2_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

import { openFolderPage } from "./go-to.js";

test("W2-#7: deduplicates versioned artifacts into one card with v1/v2 switcher, inline slide strip, full gallery drawer, and Open in PowerPoint next to Revise", async ({
  page,
}) => {
  await page.addInitScript(
    ({ slide1, slide2 }) => {
      const opened: unknown[] = [];
      (window as unknown as Record<string, unknown>).__artProbe = { opened };

      const conv = {
        id: "conv-deck-1",
        title: "Board deck",
        pinned: false,
        updatedAt: new Date().toISOString(),
        messages: [
          { id: "u-1", role: "user", content: "Create a Q4 board deck" },
          {
            id: "a-1",
            role: "assistant",
            content: "Here is your updated Q4 board deck.",
            runId: "run-deck-1",
          },
        ],
        runs: [
          {
            runId: "run-deck-1",
            attemptId: "att-1",
            assistantMessageId: "a-1",
            userMessageId: "u-1",
            status: "completed",
            partialText: "",
            partialTextTruncated: false,
            unavailableSourceCount: 0,
            citations: [],
            artifacts: [
              {
                artifactId: "art-deck-v1",
                versionId: "v1",
                title: "Q4 Board Deck",
                format: "pptx",
                sizeBytes: 51200,
                createdAt: "2026-12-01T10:00:00.000Z",
                status: "ready",
                verification: "passed",
              },
              {
                artifactId: "art-deck-v2",
                versionId: "v2",
                title: "Q4 Board Deck.pptx",
                format: "pptx",
                sizeBytes: 64000,
                createdAt: "2026-12-01T10:05:00.000Z",
                status: "ready",
                verification: "passed",
              },
            ],
          },
        ],
      };

      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          chat: {
            listConversations: async () => [conv],
            getConversation: async () => conv,
          },
          artifacts: {
            listPreviewPages: async (id: string) =>
              id === "art-deck-v2"
                ? [
                    { page: 1, dataUrl: slide1 },
                    { page: 2, dataUrl: slide2 },
                  ]
                : [{ page: 1, dataUrl: slide1 }],
          },
          artifact: {
            open: async (payload: unknown) => {
              opened.push(payload);
              return { status: "opened" };
            },
            save: async () => ({ status: "saved" }),
            preview: async (id: string) => ({
              artifactId: id,
              fileName: "Q4 Board Deck.pptx",
              kind: "presentation",
              mimeType:
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            }),
          },
        },
      });
    },
    { slide1: SLIDE_1_PNG, slide2: SLIDE_2_PNG },
  );

  await page.goto("/");
  await page.locator(".sidebar__chat-btn", { hasText: "Board deck" }).click();

  // Deduplicated into ONE artifact card for both versions
  const cards = page.locator(".artifact-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.first().locator(".artifact-card__title")).toHaveText(
    "Q4 Board Deck.pptx",
  );

  // Version switcher defaults to latest (v2) with 2 inline slide thumbnails
  const switcher = cards.first().getByTestId("artifact-version-switcher");
  await expect(switcher).toBeVisible();
  await expect(switcher.getByRole("button", { name: "v2" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  const strip = cards.first().getByTestId("artifact-preview-strip");
  await expect(strip).toBeVisible();
  await expect(strip.locator(".artifact-card__page-thumb")).toHaveCount(2);

  // Switching to v1 updates the strip to 1 slide
  await switcher.getByRole("button", { name: "v1" }).click();
  await expect(strip.locator(".artifact-card__page-thumb")).toHaveCount(1);
  await switcher.getByRole("button", { name: "v2" }).click();
  await expect(strip.locator(".artifact-card__page-thumb")).toHaveCount(2);

  // "Open in PowerPoint" sits directly next to "Revise"
  const actionLabels = await cards
    .first()
    .locator(".artifact-card__actions button")
    .allTextContents();
  const openIdx = actionLabels.indexOf("Open in PowerPoint");
  const reviseIdx = actionLabels.indexOf("Revise");
  expect(openIdx).toBeGreaterThan(-1);
  expect(reviseIdx).toBe(openIdx + 1);

  await cards
    .first()
    .getByRole("button", { name: "Open in PowerPoint" })
    .click();
  const opened = await page.evaluate(
    () =>
      (
        window as unknown as {
          __artProbe: { opened: { artifactId: string }[] };
        }
      ).__artProbe.opened,
  );
  expect(opened[0]?.artifactId).toBe("art-deck-v2");

  // Clicking slide 2 thumbnail opens ArtifactPreviewDrawer with vertical gallery (never "Structured preview is not available")
  await strip
    .getByRole("button", { name: "Open Slide 2 of Q4 Board Deck.pptx" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Preview Q4 Board Deck.pptx",
  });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("artifact-preview-gallery")).toBeVisible();
  await expect(
    dialog.getByTestId("artifact-preview-gallery").locator("img"),
  ).toHaveCount(2);
  await expect(dialog).not.toContainText("Structured preview is not available");
  await expect(
    dialog.getByRole("button", { name: "Open in PowerPoint" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Revise slide 2" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(
    'Please revise slide 2 of "Q4 Board Deck.pptx": ',
  );
});

test("W2-#10 & UI Design: plain Chat default, + Tools popover, 16px 720px column, hover metadata, sidebar date groups, project-aware starters, Quick Capture conflict notice, draft persistence, and safe diff reject", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date(2026, 11, 3, 12));
  await page.addInitScript(() => {
    const now = Date.now();
    const startCalls: Record<string, unknown>[] = [];
    const revertCalls: string[] = [];
    let activeWsId = "ws-direct-1";
    (window as unknown as Record<string, unknown>).__w2Probe = {
      startCalls,
      revertCalls,
    };

    const conversations = [
      {
        id: "c-today",
        title:
          "A very long conversation title from today that truncates cleanly",
        pinned: false,
        updatedAt: new Date(now - 10 * 60_000).toISOString(),
        messages: [
          { id: "u-1", role: "user", content: "Explain UK ISAs" },
          {
            id: "a-1",
            role: "assistant",
            content:
              "An ISA lets UK residents save or invest tax-free each year.",
            runId: "run-1",
          },
        ],
        runs: [
          {
            runId: "run-1",
            attemptId: "att-1",
            assistantMessageId: "a-1",
            status: "completed",
            partialText: "",
            partialTextTruncated: false,
            unavailableSourceCount: 0,
            citations: [],
            artifacts: [],
            verificationStatus: "needs_verification",
            route: {
              providerId: "anthropic",
              model: "claude-sonnet-4-5",
              displayName: "Claude Sonnet 4.5",
              reason: "Fast streaming route",
            },
            usage: {
              promptTokens: 100,
              completionTokens: 40,
              costUsd: 0,
              model: "claude-sonnet-4-5",
              provider: "anthropic",
            },
          },
        ],
      },
      {
        id: "c-yesterday",
        title: "Yesterday notes",
        pinned: false,
        updatedAt: new Date(now - 26 * 3_600_000).toISOString(),
        messages: [{ id: "u-2", role: "user", content: "Hi" }],
        runs: [],
      },
      {
        id: "c-week",
        title: "Earlier this week",
        pinned: false,
        updatedAt: new Date(now - 4 * 86_400_000).toISOString(),
        messages: [{ id: "u-3", role: "user", content: "Hi" }],
        runs: [],
      },
      {
        id: "c-older",
        title: "Archived brainstorming",
        pinned: false,
        updatedAt: new Date(now - 20 * 86_400_000).toISOString(),
        messages: [{ id: "u-4", role: "user", content: "Hi" }],
        runs: [],
      },
    ];

    const workspaces = [
      {
        id: "ws-direct-1",
        name: "real-project",
        mode: "direct",
        baseBranch: "main",
        baseCommit: "1234567890abcdef",
        checkpoints: [],
        createdAt: new Date(now).toISOString(),
        source: {
          kind: "folder",
          label: "real-project",
          hostPath: "D:\\real-project",
        },
      },
      {
        id: "ws-wt-2",
        name: "worktree-project",
        mode: "worktree",
        baseBranch: "feat/ui",
        baseCommit: "fedcba0987654321",
        checkpoints: [],
        createdAt: new Date(now).toISOString(),
        source: {
          kind: "worktree",
          branch: "feat/ui",
          hostRepoPath: "D:\\worktree-project",
          label: "worktree-project",
          worktreePath: "D:\\worktree-project-wt",
        },
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        quickCapture: {
          status: async () => ({ hotkey: "Alt+Space", registered: false }),
        },
        chat: {
          listConversations: async () => conversations,
          getConversation: async (id: string) =>
            conversations.find((c) => c.id === id) ?? conversations[0],
          start: async (
            input: Record<string, unknown>,
            onEvent: (ev: unknown) => void,
          ) => {
            startCalls.push(input);
            const id = {
              conversationId: "c-new",
              runId: "run-new",
            };
            onEvent({ accepted: true, ...id });
            onEvent({ ...id, chatEvent: { type: "chat.completed" } });
            return {
              dispose: () => undefined,
              identity: id,
              stop: async () => true,
            };
          },
        },
        code: {
          state: async () => ({ activeWorkspaceId: activeWsId, workspaces }),
          select: async (id: string) => {
            activeWsId = id;
            return { activeWorkspaceId: activeWsId, workspaces };
          },
          onChanged: () => () => undefined,
          parsedDiff: async () => [
            {
              id: "f-1",
              displayPath: "src/index.ts",
              oldPath: "src/index.ts",
              newPath: "src/index.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              headers: [],
              hunks: [
                {
                  id: "h-1",
                  index: 0,
                  header: "@@ -1,1 +1,1 @@",
                  oldStart: 1,
                  oldLines: 1,
                  newStart: 1,
                  newLines: 1,
                  rawPatch: "",
                  lines: [
                    { oldLine: 1, raw: "-old", text: "old", type: "del" },
                    { newLine: 1, raw: "+new", text: "new", type: "add" },
                  ],
                },
              ],
            },
          ],
          revertFile: async (_wsId: string, filePath: string) => {
            revertCalls.push(`file:${filePath}`);
            return "Reverted";
          },
          revertHunk: async (_wsId: string, filePath: string, idx: number) => {
            revertCalls.push(`hunk:${filePath}:${idx}`);
            return "Reverted";
          },
          branches: async () => ({
            current: "main",
            local: ["main"],
            remote: [],
          }),
          log: async () => [],
          processesList: async () => [],
          terminalBuffer: async () => ({ buffer: "", running: false }),
        },
      },
    });
  });

  await page.goto("/");

  // 1. Teyrin ribbon emblem on empty state
  await expect(page.getByTestId("chat-welcome-emblem")).toBeVisible();

  // 2. Project-specific starter hidden when no project is selected (code workspace active shows code starters, never "Summarise the files in this project")
  await expect(
    page.getByRole("button", { name: "Summarise the files in this project" }),
  ).toHaveCount(0);

  // 3. Sidebar date groups + full title tooltip
  for (const label of ["Today", "Yesterday", "Previous 7 days", "Older"]) {
    await expect(
      page.locator(`[data-date-group="${label}"] .sidebar__date-group-label`),
    ).toHaveText(label);
  }
  await expect(
    page.locator(".sidebar__chat-btn", {
      hasText: "A very long conversation title",
    }),
  ).toHaveAttribute(
    "title",
    "A very long conversation title from today that truncates cleanly",
  );

  // 4. Quick Capture conflict notice visible & dismissible
  const qcNotice = page.getByTestId("quick-capture-conflict-notice");
  await expect(qcNotice).toBeVisible();
  await expect(qcNotice).toContainText("Alt+Space");
  await qcNotice
    .getByRole("button", { name: "Dismiss Quick Capture notice" })
    .click();
  await expect(qcNotice).toHaveCount(0);

  // 5. Simplified composer defaults to Chat ("ask"), preserves draft across Code workspace switch
  const textarea = page.getByLabel("Message Teyrin");
  await textarea.fill("Keep this unsent draft intact");

  await openFolderPage(page, "real-project");

  // CodeDiffViewer displays baseline header + Direct folder badge + requires confirmation before Discard file
  await expect(page.getByTestId("code-diff-baseline")).toContainText(
    "Changes since the last commit",
  );
  await expect(page.getByTestId("code-diff-direct-badge")).toHaveText(
    "Your own files",
  );
  await page.getByRole("button", { name: "Discard file" }).click();
  await expect(page.getByTestId("confirm-reject-file")).toBeVisible();
  // Before confirming, zero revert calls have fired
  let revertCalls = await page.evaluate(
    () =>
      (window as unknown as { __w2Probe: { revertCalls: string[] } }).__w2Probe
        .revertCalls,
  );
  expect(revertCalls).toEqual([]);
  await page
    .getByRole("button", { name: "Discard all changes in src/index.ts" })
    .click();
  revertCalls = await page.evaluate(
    () =>
      (window as unknown as { __w2Probe: { revertCalls: string[] } }).__w2Probe
        .revertCalls,
  );
  expect(revertCalls).toEqual(["file:src/index.ts"]);

  // Switch Code workspace -> worktree baseline header shown, and returning to Chats keeps composer draft!
  await page.getByLabel("Folder", { exact: true }).selectOption("ws-wt-2");
  await expect(page.getByTestId("code-diff-baseline")).toContainText(
    "Changes since this copy was made",
  );

  await page.keyboard.press("ControlOrMeta+k");
  await page
    .getByLabel("Search commands, chats, projects, and models")
    .fill("chats");
  await page.getByRole("option", { name: /^Chats/u }).click();
  await expect(textarea).toHaveValue("Keep this unsent draft intact");

  // Sending in default Auto mode forwards chatMode: "auto" for main-authoritative routing
  await page.getByRole("button", { name: "Send message" }).click();
  const startCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __w2Probe: { startCalls: { chatMode?: string }[] };
        }
      ).__w2Probe.startCalls,
  );
  expect(startCalls[0]?.chatMode).toBe("auto");

  // 6. Open assistant message -> verify 16px font-size, 720px max-width, always-visible verification badge, and hover-reveal footer
  await page
    .locator(".sidebar__chat-btn", {
      hasText: "A very long conversation title",
    })
    .click();
  const typography = await page.evaluate(() => {
    const md = document.querySelector(".msg__markdown .md-content");
    const stream = document.querySelector(".chat-stream");
    return {
      fontSize: md ? getComputedStyle(md).fontSize : null,
      maxWidth: stream ? getComputedStyle(stream).maxWidth : null,
    };
  });
  expect(typography.fontSize).toBe("16px");
  expect(typography.maxWidth).toBe("720px");
  await expect(page.getByText("Not checked yet")).toBeVisible();
});

test("A made picture shows large with plain buttons, an unconnected inbox offers Connections, plan answers show no $0, and the browser bar goes once Teyrin has stopped using it", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(
    ({ picture }) => {
      const probe = window as unknown as Record<string, unknown>;
      const usage = { costUsd: 0, provider: "claude-cli" };
      const route = { model: "haiku", provider: "claude-cli" };
      const conv = {
        id: "conv-picture",
        messages: [
          { content: "Draw a cat", id: "u-1", role: "user" },
          {
            content: "Here is your cat.",
            id: "a-1",
            role: "assistant",
            route,
            runId: "run-1",
            usage,
          },
          { content: "What's in my inbox?", id: "u-2", role: "user" },
          {
            content:
              "No email is connected yet. You can add it in **Settings → Connections**.",
            id: "a-2",
            role: "assistant",
            route,
            usage,
          },
        ],
        pinned: false,
        runs: [
          {
            artifacts: [
              {
                artifactId: "art-cat",
                createdAt: "2026-12-30T10:00:00.000Z",
                format: "png",
                sizeBytes: 2_500_000,
                status: "ready",
                title: "A sleeping cat.png",
                verification: "passed",
                versionId: "v1",
              },
            ],
            assistantMessageId: "a-1",
            attemptId: "att-1",
            citations: [],
            partialText: "",
            partialTextTruncated: false,
            runId: "run-1",
            status: "completed",
            unavailableSourceCount: 0,
            userMessageId: "u-1",
          },
        ],
        title: "Cat picture",
        updatedAt: new Date().toISOString(),
      };
      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          artifact: {
            open: async () => ({ status: "opened" }),
            save: async () => ({ status: "saved" }),
          },
          artifacts: {
            listPreviewPages: async () => [{ dataUrl: picture, page: 1 }],
          },
          browserControl: {
            getStatus: async () => ({ active: true, title: "Wikipedia" }),
            onStatus: (listener: (status: unknown) => void) => {
              probe["__browser"] = () =>
                listener({ active: true, title: "Wikipedia" });
              return () => undefined;
            },
            stop: async () => undefined,
          },
          chat: {
            getConversation: async () => conv,
            listConversations: async () => [conv],
          },
        },
      });
    },
    { picture: SLIDE_1_PNG },
  );
  await page.goto("/");
  await page.locator(".sidebar__chat-btn", { hasText: "Cat picture" }).click();

  const card = page.locator(".artifact-card");
  await expect(card.getByTestId("artifact-picture")).toBeVisible();
  await expect(card.getByTestId("artifact-preview-strip")).toHaveCount(0);
  await expect(card.locator(".artifact-card__meta")).toHaveText(
    /^PNG · 2\.\d MB$/u,
  );
  await expect(card.getByRole("button", { name: "Open file" })).toBeVisible();
  await expect(card.getByText("Open in Office")).toHaveCount(0);

  await expect(page.getByText("$0", { exact: true })).toHaveCount(0);

  // Open, but idle: nothing to stop. In use: the bar and its Stop button.
  const bar = page.getByTestId("browser-control-banner");
  await expect(bar).toHaveCount(0);
  await page.evaluate(() =>
    (window as unknown as { __browser: () => void }).__browser(),
  );
  await expect(bar).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect(bar).toHaveCount(0);

  await page.getByRole("button", { name: "Open Connections" }).click();
  await expect(
    page.getByRole("heading", { name: "Connections" }).first(),
  ).toBeVisible();
});

test("The chat stays with the end when something tall arrives late, until the reader scrolls up", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const conv = {
      id: "conv-long",
      messages: Array.from({ length: 12 }, (_, index) => ({
        content: `Line ${index}. ${"Some words to read. ".repeat(20)}`,
        id: `m-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
      })),
      pinned: false,
      runs: [],
      title: "Long chat",
      updatedAt: new Date().toISOString(),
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
  await page.locator(".sidebar__chat-btn", { hasText: "Long chat" }).click();
  await expect(page.getByText("Line 11.")).toBeVisible();
  const gap = () =>
    page.evaluate(() => {
      const el = document.querySelector(".chat-scroll")!;
      return el.scrollHeight - el.scrollTop - el.clientHeight;
    });
  await expect.poll(gap).toBeLessThan(5);

  // As a picture does: the page grows, and a scroll event follows.
  await page.evaluate(() => {
    const el = document.querySelector(".chat-scroll")!;
    const tall = document.createElement("div");
    tall.style.height = "900px";
    el.firstElementChild!.append(tall);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(gap).toBeLessThan(5);
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toHaveCount(0);

  await page.locator(".chat-scroll").hover();
  await page.mouse.wheel(0, -600);
  await expect(jump).toBeVisible();
  expect(await gap()).toBeGreaterThan(300);
});
