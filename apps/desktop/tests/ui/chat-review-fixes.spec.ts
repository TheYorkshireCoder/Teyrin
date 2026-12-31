import { expect, test } from "@playwright/test";

test("F1-UI & F2-UI: blocked Orchestrate preserves the draft, offers a folder picker in chat, and retries in Orchestrate mode", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const startCalls: unknown[] = [];
    const retryCalls: unknown[] = [];
    const folderChoices: unknown[] = [];
    (window as unknown as Record<string, unknown>).__startCalls = startCalls;
    (window as unknown as Record<string, unknown>).__retryCalls = retryCalls;
    (window as unknown as Record<string, unknown>).__folderChoices =
      folderChoices;

    const prerequisiteSummary = {
      workPackageId: "wp-prereq-1",
      status: "needs_verification",
      currentStage: "prerequisite",
      prerequisiteMissing: "git_workspace",
      goal: "Add dark mode toggle",
      localAttempts: 0,
      maxLocalRepairAttempts: 2,
      cloudEscalated: false,
      spentUsd: 0,
      maxSpendUsd: 1,
      verificationPassed: false,
      verificationSummary:
        "Orchestrate needs a Git repository. Choose a repository folder in this chat, then try again. Teyrin will create the isolated worktree.",
    };

    const persistedFailedConv = {
      id: "conv-failed-orch",
      title: "Add dark mode toggle",
      pinned: false,
      updatedAt: "2026-12-01T15:00:00.000Z",
      messages: [
        {
          id: "u-1",
          role: "user",
          content: "Add dark mode toggle",
        },
        {
          id: "a-1",
          role: "assistant",
          content:
            "Open a local Git repository in Code first, then re-run in Orchestrate mode.",
          runId: "run-prereq-1",
        },
      ],
      runs: [
        {
          runId: "run-prereq-1",
          attemptId: "att-1",
          assistantMessageId: "a-1",
          userMessageId: "u-1",
          chatMode: "orchestrate",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [],
          orchestration: prerequisiteSummary,
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [persistedFailedConv],
          getConversation: async () => persistedFailedConv,
          start: async (
            input: Record<string, unknown>,
            cb: (payload: unknown) => void,
          ) => {
            startCalls.push(input);
            setTimeout(() => {
              cb({
                accepted: true,
                conversationId: "conv-failed-orch",
                runId: "run-prereq-live",
              });
              cb({
                conversationId: "conv-failed-orch",
                runId: "run-prereq-live",
                chatEvent: {
                  type: "orchestration.updated",
                  orchestration: prerequisiteSummary,
                },
              });
              cb({
                conversationId: "conv-failed-orch",
                runId: "run-prereq-live",
                chatEvent: {
                  type: "chat.delta",
                  content:
                    "Open a local Git repository in Code first, then re-run in Orchestrate mode.",
                },
              });
              cb({
                conversationId: "conv-failed-orch",
                runId: "run-prereq-live",
                chatEvent: {
                  type: "chat.completed",
                  orchestration: prerequisiteSummary,
                },
              });
            }, 15);
            return {
              identity: {
                conversationId: "conv-failed-orch",
                runId: "run-prereq-live",
              },
              stop: async () => true,
              dispose: () => undefined,
            };
          },
          retry: async (runId: string) => {
            retryCalls.push(runId);
            return {
              identity: {
                conversationId: "conv-failed-orch",
                runId: "run-retry-2",
              },
              stop: async () => true,
              dispose: () => undefined,
            };
          },
        },
        code: {
          state: async () => ({ workspaces: [] }),
          onChanged: () => () => undefined,
          openFolder: async (projectId: string | null) => {
            folderChoices.push(projectId);
          },
        },
      },
    });
  });

  await page.goto("/");

  // Switch to Orchestrate via Tools & modes popover and send with no Git workspace open
  await page.getByTestId("composer-tools-btn").click();
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  await page
    .getByTestId("composer-tools-popover")
    .locator('[data-mode="orchestrate"]')
    .click();
  const textarea = page.getByLabel("Message Teyrin");
  await textarea.fill("Add dark mode toggle");
  await page.getByRole("button", { name: "Send message" }).click();

  // Prerequisite callout is immediately visible at top of card (not collapsed)
  const prereqCallout = page.getByTestId("orchestration-prerequisite-callout");
  await expect(prereqCallout).toBeVisible();
  await expect(prereqCallout).toContainText(
    "Orchestrate needs a Git repository",
  );

  // Zero completed stages on the 4-step rail
  const steps = page.locator(
    '[data-testid="orchestration-rail"] [data-step-state="done"]',
  );
  await expect(steps).toHaveCount(0);

  // No model-route error shown
  await expect(page.getByText("Check the selected route")).toHaveCount(0);

  // User's draft is preserved in the composer
  await expect(textarea).toHaveValue("Add dark mode toggle");

  await page.getByTestId("orchestration-choose-folder-btn").click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as Record<string, unknown>).__folderChoices,
      ),
    )
    .toEqual([null]);
  await expect(textarea).toHaveValue("Add dark mode toggle");

  // Reopen the conversation from Recent chats while switching composer to Ask
  await page
    .locator(".sidebar__chat-btn", { hasText: "Add dark mode toggle" })
    .click();
  await expect(page.getByTestId("orchestration-card")).toBeVisible();
  await expect(
    page.getByTestId("orchestration-prerequisite-callout"),
  ).toBeVisible();

  // Regenerate uses the stored Orchestrate mode while Auto remains selected.
  await page.getByRole("button", { name: "Switch back to Auto mode" }).click();
  await page.getByRole("button", { name: "Regenerate response" }).click();

  await expect(page.locator('[data-active-mode="auto"]')).toBeVisible();
  const startCalls = await page.evaluate(
    () =>
      (window as unknown as { __startCalls: { chatMode?: string }[] })
        .__startCalls,
  );
  expect(startCalls.at(-1)?.chatMode).toBe("orchestrate");
});

test("F4: interrupted orchestration exposes Review pending action and resolves cleanly across reopen", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let pending = [
      {
        intentId: "intent-merge-42",
        workPackageId: "wp-reconcile-1",
        stage: "merge",
        targetBranch: "feat/orchestrate-fix",
        worktreePath: "C:/repo/.teyrin-worktrees/orch-42",
        note: "Interrupted during git merge to main after approval.",
        payloadHash: "abcdef1234567890",
        status: "needs_reconciliation",
      },
    ];
    const resolutions: unknown[] = [];
    (window as unknown as Record<string, unknown>).__resolutions = resolutions;

    const conv = {
      id: "conv-reconcile",
      title: "Interrupted merge",
      pinned: false,
      updatedAt: "2026-12-01T15:00:00.000Z",
      messages: [
        { id: "u-1", role: "user", content: "Merge the verified branch" },
        {
          id: "a-1",
          role: "assistant",
          content: "Merge was interrupted before completion.",
          runId: "run-rec-1",
        },
      ],
      runs: [
        {
          runId: "run-rec-1",
          attemptId: "att-1",
          assistantMessageId: "a-1",
          userMessageId: "u-1",
          chatMode: "orchestrate",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [],
          orchestration: {
            workPackageId: "wp-reconcile-1",
            status: "needs_reconciliation",
            currentStage: "merge",
            goal: "Merge verified fix",
            baseBranch: "main",
            worktreeBranch: "feat/orchestrate-fix",
            localAttempts: 1,
            maxLocalRepairAttempts: 2,
            cloudEscalated: false,
            spentUsd: 0.12,
            maxSpendUsd: 1,
            reconciliationPendingCount: 1,
          },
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
        orchestrate: {
          listReconciliations: async () => [...pending],
          resolveReconciliation: async (input: {
            readonly intentId: string;
            readonly resolution: "committed" | "failed";
          }) => {
            resolutions.push(input);
            pending = pending.filter((p) => p.intentId !== input.intentId);
            return { ok: true };
          },
        },
      },
    });
  });

  await page.goto("/");
  await page
    .locator(".sidebar__chat-btn", { hasText: "Interrupted merge" })
    .click();

  await expect(
    page.getByTestId("orchestration-reconciliation-callout"),
  ).toBeVisible();
  await page.getByTestId("orchestration-review-reconciliation-btn").click();

  const panel = page.getByTestId("orchestration-reconciliation-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Merge worktree branch");
  await expect(panel).toContainText("feat/orchestrate-fix");
  await expect(panel).toContainText("Interrupted during git merge to main");

  await page.getByTestId("orchestration-confirm-landed-btn").click();
  await expect(
    page.getByTestId("orchestration-reconciliation-callout"),
  ).toHaveCount(0);
  await expect(
    page.getByTestId("orchestration-reconciliation-resolved"),
  ).toContainText("already landed");

  const resolutions = await page.evaluate(
    () =>
      (
        window as unknown as {
          __resolutions: { intentId: string; resolution: string }[];
        }
      ).__resolutions,
  );
  expect(resolutions).toHaveLength(1);
  expect(resolutions[0]).toMatchObject({
    intentId: "intent-merge-42",
    resolution: "committed",
  });

  // Switch away and reopen conversation -> stays cleared
  await page.getByRole("button", { name: "New chat" }).click();
  await page
    .locator(".sidebar__chat-btn", { hasText: "Interrupted merge" })
    .click();
  await expect(
    page.getByTestId("orchestration-reconciliation-callout"),
  ).toHaveCount(0);
});

test("U5, U8, U9, W5, W6: compact 944x615 Sources + Composer, single artifact extension, Incognito draft isolation, Weather units, and ApprovalCard Always allow prominence", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const conv = {
      id: "conv-rich",
      title: "Q4 Review & Weather",
      pinned: false,
      updatedAt: "2026-12-01T15:00:00.000Z",
      messages: [
        { id: "u-1", role: "user", content: "Show brief and Leeds weather" },
        {
          id: "a-1",
          role: "assistant",
          content: [
            "Here is the summary [cite-1].",
            "",
            "```teyrin-weather",
            JSON.stringify({
              bestWindow: "Best window: 10am–1pm",
              location: "Leeds",
              dateLabel: "Today",
              tempRangeC: "8°–14°",
              summary: "Light showers",
              windSummary: "12 mph SW",
              hourly: [
                { time: "09:00", icon: "rain", tempC: 9, rainPct: 60 },
                {
                  time: "12:00",
                  icon: "partly_cloudy",
                  tempC: 13,
                  rainPct: 20,
                },
              ],
            }),
            "```",
            "",
            "```teyrin-bars",
            JSON.stringify({
              caption: "Target prices, not current offers.",
              items: [
                { label: "Fair", ratio: 0.74, tone: "amber", value: "£850" },
                {
                  label: "Excellent",
                  ratio: 0.87,
                  tone: "green",
                  value: "£1,000",
                },
              ],
              schemaVersion: 1,
              title: "What I'd be prepared to pay",
            }),
            "```",
            "",
            "```teyrin-gallery",
            JSON.stringify({
              images: [
                {
                  alt: "Cragside woodland",
                  attribution: "Wikipedia · Wikimedia Commons",
                  dataUrl:
                    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  sourceTitle: "Cragside",
                  sourceUrl: "https://en.wikipedia.org/wiki/Cragside",
                  url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Cragside.jpg",
                },
                {
                  alt: "Blocked attacker host",
                  url: "https://attacker.example/p.png?d=secret",
                },
              ],
              schemaVersion: 1,
              title: "Cragside",
            }),
            "```",
          ].join("\n"),
          runId: "run-rich-1",
        },
      ],
      runs: [
        {
          runId: "run-rich-1",
          attemptId: "att-1",
          assistantMessageId: "a-1",
          userMessageId: "u-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [
            {
              sourceId: "cite-1",
              classification: "internal",
              locator: "docs/q4-strategy.md",
              title: "Q4 Strategy Source",
            },
          ],
          artifacts: [
            {
              artifactId: "art-docx-1",
              versionId: "v1",
              title: "Q4 Strategy Brief.docx",
              format: "docx",
              sizeBytes: 42000,
              createdAt: "2026-12-01T15:00:00.000Z",
              status: "ready",
              verification: "passed",
            },
          ],
        },
      ],
    };

    const approvals = [
      {
        approvalId: "apr-w6",
        nonce: "n-1",
        conversationId: "conv-rich",
        toolName: "github.comment",
        title: "Post PR comment",
        summary: "Comment on PR #12",
        payloadText: "Looks good to merge.",
        effectClass: "external",
        createdAt: "2026-12-01T15:00:00.000Z",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
          clearIncognito: async () => undefined,
        },
        artifact: {
          preview: async () => ({
            artifactId: "art-docx-1",
            fileName: "Q4 Strategy Brief.docx.docx",
            kind: "document",
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          }),
        },
        approvals: {
          list: async () => approvals,
          sessionRules: async () => [],
          onChanged: () => () => undefined,
          decide: async () => ({ pending: [], resolved: true }),
        },
      },
    });
  });

  // Compact viewport 944x615
  await page.setViewportSize({ width: 944, height: 615 });
  await page.goto("/");

  // U9: Type a regular draft, enter Incognito -> draft must NOT leak across privacy boundary
  const composer = page.getByLabel("Message Teyrin");
  await composer.fill("My confidential regular draft");
  await page.getByRole("button", { name: "Start Incognito chat" }).click();

  await expect(composer).toHaveValue("");
  await expect(page.getByTestId("incognito-retention-info")).toContainText(
    "Not saved to your chats, search or memory.",
  );
  await expect(page.getByTestId("incognito-routing-info")).toContainText(
    "An online model still receives what you type.",
  );
  await expect(
    page.getByRole("button", {
      name: "Brainstorm ideas without saving to memory",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Summarise the files in this project/u }),
  ).toHaveCount(0);
  await expect(page.getByTestId("incognito-bring-draft-btn")).toBeVisible();

  // Exit Incognito -> regular draft is still intact!
  await page.getByRole("button", { name: /Clear & Exit/u }).click();
  await expect(composer).toHaveValue("My confidential regular draft");

  // Open rich conversation at 944x615
  await page
    .locator(".sidebar__chat-btn", { hasText: "Q4 Review & Weather" })
    .click();

  // W5: Weather card explicit units & best window + horizontal bars comparison card
  await expect(page.locator(".weather-card__range")).toHaveText("8°–14°C");
  await expect(page.locator(".weather-card__slot-temp").first()).toHaveText(
    "9°C",
  );
  await expect(page.locator(".weather-card__slot-rain").first()).toHaveText(
    "60% rain",
  );
  await expect(page.locator(".weather-card__best-window")).toHaveText(
    "Best window: 10am–1pm",
  );
  await expect(page.locator(".bars-card__title")).toHaveText(
    "What I'd be prepared to pay",
  );
  await expect(page.locator(".bars-card__value").first()).toHaveText("£850");

  // Deep review Finding 6 & 7: Gallery card loads inline dataUrl image under real CSP
  // and drops non-Wikimedia attacker image URLs completely.
  const galleryImgs = page.locator(".gallery-card__img");
  await expect(galleryImgs).toHaveCount(1);
  await expect(galleryImgs.first()).toBeVisible();
  await expect
    .poll(() =>
      galleryImgs
        .first()
        .evaluate(
          (img) =>
            (img as HTMLImageElement).complete &&
            (img as HTMLImageElement).naturalWidth > 0,
        ),
    )
    .toBe(true);

  // W6: ApprovalCard Always allow has lower prominence than Allow once
  const allowOnceBtn = page.getByRole("button", { name: "Allow once" });
  const alwaysAllowBtn = page.getByRole("button", { name: "Always allow" });
  await expect(allowOnceBtn).toHaveClass(/primary-button/u);
  await expect(alwaysAllowBtn).toHaveClass(/approval-card__always-allow/u);
  await expect(alwaysAllowBtn).not.toHaveClass(/primary-button/u);
  await expect(alwaysAllowBtn).not.toHaveClass(/secondary-button/u);

  // U8: Artifact card & preview dialog never duplicate .docx.docx
  await expect(page.locator(".artifact-card__title")).toHaveText(
    "Q4 Strategy Brief.docx",
  );
  await page
    .getByRole("button", { name: "Preview Q4 Strategy Brief.docx" })
    .click();
  const previewDialog = page.getByRole("dialog", {
    name: "Preview Q4 Strategy Brief.docx",
  });
  await expect(previewDialog).toBeVisible();
  await expect(previewDialog.locator("h2")).toHaveText(
    "Q4 Strategy Brief.docx",
  );
  await expect(previewDialog).not.toContainText(".docx.docx");
  await page.getByRole("button", { name: "Close preview" }).click();

  // U5: Open Sources at 944x615 -> sidebar auto-collapses, reading column stays wide, composer stays single-row with More overflow menu
  await page.getByTestId("chat-header-details-btn").click();
  await page.getByRole("menuitem", { name: "Open Sources panel" }).click();
  await expect(
    page.getByRole("complementary", { name: "Sources" }),
  ).toBeVisible();
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-sidebar-collapsed",
    "true",
  );

  await expect
    .poll(async () => {
      const col = await page.evaluate(
        () =>
          document.querySelector(".chat-column")?.getBoundingClientRect()
            .width ?? 0,
      );
      return col;
    })
    .toBeGreaterThanOrEqual(500);

  const layoutMetrics = await page.evaluate(() => {
    const col = document.querySelector(".chat-column")?.getBoundingClientRect();
    const toolbar = document
      .querySelector(".composer-toolbar")
      ?.getBoundingClientRect();
    const sendBtn = document
      .querySelector('[aria-label="Send message"]')
      ?.getBoundingClientRect();
    return {
      colWidth: col?.width ?? 0,
      toolbarHeight: toolbar?.height ?? 0,
      sendVisible: Boolean(sendBtn && sendBtn.width > 0 && sendBtn.height > 0),
    };
  });
  expect(layoutMetrics.colWidth).toBeGreaterThanOrEqual(500);
  expect(layoutMetrics.toolbarHeight).toBeLessThanOrEqual(56);
  expect(layoutMetrics.sendVisible).toBe(true);

  await expect(page.getByLabel("Model route")).toBeVisible();
  await page.getByTestId("composer-tools-btn").click();
  const toolsPopover = page.getByTestId("composer-tools-popover");
  await expect(toolsPopover).toBeVisible();
  await expect(toolsPopover.getByLabel("Privacy level")).toBeVisible();
  await expect(
    toolsPopover.getByRole("button", { name: "What Teyrin will see" }),
  ).toBeVisible();
  await expect(
    toolsPopover.getByRole("button", { name: "Compare two models" }),
  ).toBeVisible();
  await expect(
    toolsPopover.getByRole("button", { name: "Voice mode" }),
  ).toBeVisible();
});

test("Move Chat to Project, back to General, and Move Chat to Private Vault (locked guidance + unlocked success)", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const moveProjectCalls: Array<{
      conversationId: string;
      projectId: string | null;
    }> = [];
    const movePrivateCalls: string[] = [];
    let vaultUnlocked = false;
    let conversations: Array<{
      id: string;
      messages: Array<{
        content: string;
        id: string;
        role: "assistant" | "user";
      }>;
      pinned: boolean;
      projectId: string | null;
      runs: unknown[];
      title: string;
      updatedAt: string;
    }> = [
      {
        id: "conv-move-1",
        messages: [
          { id: "m-u1", role: "user", content: "Draft Q2 roadmap milestones" },
          {
            id: "m-a1",
            role: "assistant",
            content: "Here is a concise Q2 roadmap outline.",
          },
        ],
        pinned: false,
        projectId: null,
        runs: [],
        title: "Q2 Roadmap Notes",
        updatedAt: new Date().toISOString(),
      },
    ];

    const projects = [
      {
        id: "proj-alpha",
        name: "Alpha Launch",
        revision: 1,
        selected: false,
        status: "active" as const,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "proj-beta",
        name: "Beta Research",
        revision: 1,
        selected: false,
        status: "active" as const,
        updatedAt: new Date().toISOString(),
      },
    ];

    (window as unknown as Record<string, unknown>).__moveProbe = {
      getMovePrivateCalls: () => movePrivateCalls,
      getMoveProjectCalls: () => moveProjectCalls,
      setVaultUnlocked: (next: boolean) => {
        vaultUnlocked = next;
      },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          clearIncognito: async () => ({ cleared: true }),
          getConversation: async (id: string) =>
            conversations.find((c) => c.id === id) ?? null,
          listConversations: async () => conversations.map((c) => ({ ...c })),
          moveToPrivate: async (conversationId: string) => {
            movePrivateCalls.push(conversationId);
            if (!vaultUnlocked) {
              throw new Error(
                "Private Vault is locked. Unlock your vault with your PIN first.",
              );
            }
            conversations = conversations.filter(
              (c) => c.id !== conversationId,
            );
            return {
              removedConversationId: conversationId,
              vaultConversationId: `vault-${conversationId}`,
            };
          },
          moveToProject: async (
            conversationId: string,
            projectId: string | null,
          ) => {
            moveProjectCalls.push({ conversationId, projectId });
            conversations = conversations.map((c) =>
              c.id === conversationId ? { ...c, projectId } : c,
            );
            return { conversationId, projectId };
          },
        },
        privateVault: {
          getStatus: async () => ({
            autoLockMinutes: 15,
            configured: true,
            conversationCount: vaultUnlocked ? 1 : 0,
            failedAttempts: 0,
            lockedUntil: null,
            remainingLockoutMs: 0,
            remainingLockoutSeconds: 0,
            unlocked: vaultUnlocked,
          }),
          listConversations: async () =>
            vaultUnlocked
              ? [
                  {
                    createdAt: new Date().toISOString(),
                    id: "vault-conv-move-1",
                    messageCount: 2,
                    preview: "Draft Q2 roadmap milestones",
                    title: "Q2 Roadmap Notes",
                    updatedAt: new Date().toISOString(),
                  },
                ]
              : [],
          onLockChanged: () => () => undefined,
        },
        project: {
          getCatalogue: async () => ({
            projects,
            revision: 1,
          }),
          onChanged: () => () => undefined,
        },
      },
    });
  });

  await page.goto("/");

  // Open the regular chat
  await page
    .locator(".sidebar__chat-btn", { hasText: "Q2 Roadmap Notes" })
    .click();

  // Header Move button is visible for regular active chats, hidden for Incognito
  const headerMoveBtn = page.getByTestId("chat-header-move-btn");
  await expect(headerMoveBtn).toBeVisible();
  await page.getByTestId("chat-header-details-btn").click();
  await page.getByRole("menuitem", { name: "Start Incognito chat" }).click();
  await expect(headerMoveBtn).toHaveCount(0);
  await page.getByRole("button", { name: /Clear & Exit/u }).click();
  await page
    .locator(".sidebar__chat-btn", { hasText: "Q2 Roadmap Notes" })
    .click();
  await expect(headerMoveBtn).toBeVisible();

  // 1. Sidebar ··· menu opens, closes on Escape, then moves chat into Alpha Launch
  const moreBtn = page.getByTestId("chat-row-more-conv-move-1");
  await page.locator(".sidebar__chat-row", { has: moreBtn }).hover();
  await moreBtn.click();
  const rowMenu = page.getByTestId("chat-row-menu-conv-move-1");
  await expect(rowMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rowMenu).toHaveCount(0);

  await page.locator(".sidebar__chat-row", { has: moreBtn }).hover();
  await moreBtn.click();
  await rowMenu.getByRole("menuitem", { name: "Move to project…" }).click();
  await rowMenu.getByRole("menuitemradio", { name: "Alpha Launch" }).click();

  const notice = page.getByTestId("app-action-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Moved chat to Alpha Launch");
  await expect(page.locator(".chat-topbar__left")).toContainText(
    "Alpha Launch",
  );

  // 2. Reopen Move menu from header -> Alpha Launch is marked current, General (no project) moves it back
  await headerMoveBtn.click();
  const headerMenu = page.getByTestId("chat-header-move-menu");
  await expect(headerMenu).toBeVisible();
  await headerMenu.getByRole("menuitem", { name: "Move to project…" }).click();
  await expect(
    headerMenu.getByRole("menuitemradio", { name: "Alpha Launch" }),
  ).toHaveAttribute("aria-checked", "true");
  await headerMenu
    .getByRole("menuitemradio", { name: "General (no project)" })
    .click();
  await expect(notice).toContainText("Moved chat to General");

  // 3. Move to Private Vault when locked -> shows inline confirmation, then locked-vault guidance with jump button
  await page.locator(".sidebar__chat-row", { has: moreBtn }).hover();
  await moreBtn.click();
  await rowMenu
    .getByRole("menuitem", { name: "Move to Private Vault" })
    .click();
  const confirmBox = page.getByTestId("move-to-private-confirm");
  await expect(confirmBox).toContainText(
    "to your Private Vault? It is encrypted there and the regular copy is deleted.",
  );
  await confirmBox.getByRole("button", { name: "Move to Private" }).click();

  await expect(notice).toContainText("Your Private Vault is locked.");
  await notice.getByRole("button", { name: "Open Private Vault" }).click();
  await expect(
    page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("button", { name: "Private" }),
  ).toHaveAttribute("aria-current", "page");

  // 4. Simulate unlocking vault, open the chat again, move it to Private Vault -> removed from regular sidebar!
  await page.evaluate(() => {
    (
      window as unknown as {
        __moveProbe: { setVaultUnlocked: (v: boolean) => void };
      }
    ).__moveProbe.setVaultUnlocked(true);
  });
  await page
    .locator(".sidebar__chat-btn", { hasText: "Q2 Roadmap Notes" })
    .click();

  await page.locator(".sidebar__chat-row", { has: moreBtn }).hover();
  await moreBtn.click();
  await rowMenu
    .getByRole("menuitem", { name: "Move to Private Vault" })
    .click();
  await page
    .getByTestId("move-to-private-confirm")
    .getByRole("button", { name: "Move to Private" })
    .click();

  await expect(
    page.locator(".sidebar__chat-btn", { hasText: "Q2 Roadmap Notes" }),
  ).toHaveCount(0);
  await expect(notice).toContainText("Moved chat to Private Vault");
  await expect(
    notice.getByRole("button", { name: "Open Private Vault" }),
  ).toBeVisible();

  const probeResult = await page.evaluate(() => {
    const p = (
      window as unknown as {
        __moveProbe: {
          getMovePrivateCalls: () => string[];
          getMoveProjectCalls: () => Array<{
            conversationId: string;
            projectId: string | null;
          }>;
        };
      }
    ).__moveProbe;
    return {
      movePrivateCalls: p.getMovePrivateCalls(),
      moveProjectCalls: p.getMoveProjectCalls(),
    };
  });
  expect(probeResult.moveProjectCalls).toEqual([
    { conversationId: "conv-move-1", projectId: "proj-alpha" },
    { conversationId: "conv-move-1", projectId: null },
  ]);
  expect(probeResult.movePrivateCalls).toEqual(["conv-move-1", "conv-move-1"]);
});

test("Chat starts in General, links a folder explicitly, and starts or opens project chats from the sidebar", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let selectedProjectId: string | undefined = "clear";
    let activeWorkspaceId = "test-folder";
    const sent: { codeWorkspaceId?: string | null }[] = [];
    const folder = (id: string, name: string, projectId?: string) => ({
      id,
      name,
      projectId,
      mode: "direct",
      baseBranch: "main",
      source: { kind: "folder", hostPath: "/tmp/" + id },
    });
    const testFolder = folder("test-folder", "Old test folder");
    const linked = folder("new-folder", "My standalone folder");
    const projectFolder = folder(
      "clear-folder",
      "ClearGap repository",
      "clear",
    );
    const catalogue = () => ({
      revision: 1,
      selectedProjectId,
      projects: [{ id: "clear", name: "ClearGap", status: "active" }],
    });
    const chats = [
      {
        id: "chat-roadmap",
        title: "Roadmap discussion",
        projectId: "clear",
        updatedAt: new Date().toISOString(),
        messages: [],
        runs: [],
      },
    ];
    Object.assign(window, {
      __folderSent: sent,
      teyrin: {
        project: {
          getCatalogue: async () => catalogue(),
          select: async ({ projectId }: { projectId: string }) => {
            selectedProjectId = projectId;
            activeWorkspaceId = "clear-folder";
          },
          selectRoot: async () => {
            selectedProjectId = undefined;
            activeWorkspaceId = "test-folder";
          },
          onChanged: () => () => undefined,
        },
        code: {
          state: async () => ({
            activeWorkspaceId,
            workspaces: [testFolder, linked, projectFolder],
          }),
          onChanged: () => () => undefined,
          openFolder: async () => {
            activeWorkspaceId = linked.id;
            return linked;
          },
        },
        chat: {
          listConversations: async () => chats,
          getConversation: async () => chats[0],
          start: async (input: { codeWorkspaceId?: string | null }) => {
            sent.push(input);
            return {
              identity: { conversationId: "new-chat", runId: "new-run" },
              stop: async () => true,
              dispose: () => undefined,
            };
          },
        },
      },
    });
  });
  await page.goto("/");
  const projectChats = page.getByRole("region", { name: "Project chats" });
  await expect(
    projectChats.getByRole("button", { name: "New chat in ClearGap" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByLabel("Active folder")).toHaveCount(0);
  await expect(page.getByLabel("Message Teyrin")).toHaveValue("");
  await page.getByRole("button", { name: "Tools and modes" }).click();
  await expect(page.getByLabel("Chat project")).toHaveValue("");
  await page.getByRole("button", { name: "Link folder" }).click();
  await expect(page.getByLabel("Active folder")).toContainText(
    "My standalone folder",
  );
  await page.reload();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByLabel("Active folder")).toHaveCount(0);
  await projectChats
    .getByRole("button", { name: "New chat in ClearGap" })
    .click();
  await expect(page.getByLabel("Active folder")).toContainText(
    "ClearGap repository",
  );
  await projectChats
    .getByRole("button", { exact: true, name: "Roadmap discussion" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Roadmap discussion" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByLabel("Active folder")).toHaveCount(0);
  await page.getByLabel("Message Teyrin").fill("Hello");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __folderSent: { codeWorkspaceId?: string | null }[];
            }
          ).__folderSent[0]?.codeWorkspaceId,
      ),
    )
    .toBe(null);
});

test("Smaller Point #6 UI: WeatherCard replaces rain icons below 20% rain chance with cloud icons and leads with Mostly dry", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const conv = {
      id: "conv-dry-weather",
      title: "Alnwick Weather",
      pinned: false,
      updatedAt: "2026-12-29T15:00:00.000Z",
      messages: [
        { id: "u-1", role: "user", content: "What's the weather in Alnwick?" },
        {
          id: "a-1",
          role: "assistant",
          content: [
            "Mostly dry through the day in Alnwick.",
            "",
            "```teyrin-weather",
            JSON.stringify({
              bestWindow: "Mostly dry through the day",
              dateLabel: "Tomorrow · Wed 30 Dec",
              hourly: [
                { icon: "rain", rainPct: 0, tempC: 6, time: "09:00" },
                { icon: "rain", rainPct: 11, tempC: 7, time: "10:00" },
              ],
              location: "Alnwick, England",
              summary: "Rain · up to 11% rain chance",
              tempRangeC: "3–8°C",
              windSummary: "Wind ~14 km/h",
            }),
            "```",
          ].join("\n"),
        },
      ],
      runs: [],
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
    .getByRole("button", { exact: true, name: "Alnwick Weather" })
    .click();

  const card = page.locator(".weather-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".weather-card__summary")).toHaveText(
    "Mostly dry · up to 11% rain chance",
  );
  await expect(card.locator(".weather-card__svg--rain")).toHaveCount(0);
  await expect(card.locator(".weather-card__svg--cloud")).toHaveCount(3);
});
