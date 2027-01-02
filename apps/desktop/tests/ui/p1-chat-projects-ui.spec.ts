import { expect, test } from "@playwright/test";

test("P1 Composer simplification: hides 4-way mode picker behind toggle, shows project chip, access ceiling, Bypass scope+Revoke, Stop, and receipt popover", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    let bypassEnabled = true;
    const bypassCalls: boolean[] = [];
    let stopCalled = false;
    const startCalls: Array<Record<string, unknown>> = [];

    (window as unknown as Record<string, unknown>).__p1ComposerProbe = {
      bypassCalls,
      getStopCalled: () => stopCalled,
      startCalls,
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [
            {
              id: "conv-receipt",
              pinned: false,
              projectId: "proj-alpha",
              runs: [],
              title: "Architecture check",
              updatedAt: "2026-12-22T07:00:00.000Z",
              messages: [
                {
                  content: "Summarise the release plan without editing files.",
                  id: "m-user-1",
                  role: "user",
                },
                {
                  content:
                    "Here is a concise summary of the release milestones and risks.",
                  id: "m-asst-1",
                  role: "assistant",
                  chatMode: "ask",
                  routeDecision: {
                    confidence: 0.94,
                    decomposabilityScore: 0.12,
                    domain: "documents",
                    readOnlyCeiling: true,
                    reason:
                      "Read-only summary routed locally to keep drafts private.",
                    resolvedMode: "ask",
                    stage: "deterministic",
                    topology: "direct",
                    version: "task-route-v1",
                    walletHint: "local",
                  },
                },
              ],
            },
          ],
          start: async (
            input: Record<string, unknown>,
            onEvent: (event: unknown) => void,
          ) => {
            startCalls.push(input);
            const identity = {
              attemptId: `att-${startCalls.length}`,
              conversationId: `conv-${startCalls.length}`,
              requestId: `req-${startCalls.length}`,
              runId: `run-${startCalls.length}`,
              streamId: `str-${startCalls.length}`,
              taskId: `task-${startCalls.length}`,
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.started" },
            });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => {
                stopCalled = true;
                return true;
              },
            };
          },
        },
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "proj-alpha",
                name: "Q1 Product Launch",
                status: "active",
                updatedAt: "2026-12-22T06:00:00.000Z",
              },
            ],
            revision: 1,
            selectedProjectId: "proj-alpha",
          }),
        },
        toolApprovals: {
          alwaysAllowed: async () => [],
          askAgain: async () => [],
          resetAll: async () => [],
          bypassPermissions: {
            get: async () => ({ enabled: bypassEnabled }),
            set: async (next: boolean) => {
              bypassCalls.push(next);
              bypassEnabled = next;
              return { enabled: bypassEnabled };
            },
          },
        },
      },
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  // Single project chip, clean default bar (no Read only or Cloud allowed pills), model choice pill, active Bypass indicator with scope + Revoke
  await expect(page.getByTestId("composer-project-chip")).toHaveText(
    "Q1 Product Launch",
  );
  await expect(page.getByTestId("composer-anchor-mode")).toHaveCount(0);
  await expect(page.getByTestId("composer-anchor-privacy")).toHaveCount(0);
  await expect(page.getByLabel("Model route")).toBeVisible();

  const bypass = page.getByTestId("composer-bypass-indicator");
  await expect(bypass).toBeVisible();
  await expect(bypass).toContainText("Not asking");
  await expect(bypass).toContainText("All folders");
  await expect(
    bypass.getByRole("button", { name: "Ask me again" }),
  ).toBeVisible();

  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("composer-simplified-light.png"),
  });

  // Open Tools popover: 4-way Ask/Plan/Build/Orchestrate hidden behind explicit toggle
  await page.getByTestId("composer-tools-btn").click();
  const popover = page.getByTestId("composer-tools-popover");
  await expect(popover).toBeVisible();
  await expect(popover.locator('[data-mode="auto"]')).toBeVisible();
  for (const mode of ["ask", "plan", "build", "orchestrate"]) {
    await expect(popover.locator(`[data-mode="${mode}"]`)).toBeHidden();
  }
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  for (const mode of ["ask", "plan", "build", "orchestrate"]) {
    await expect(popover.locator(`[data-mode="${mode}"]`)).toBeVisible();
  }
  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("composer-advanced-modes-light.png"),
  });
  await popover.locator('[data-mode="plan"]').click();
  await expect(page.getByTestId("composer-anchor-mode")).toHaveText(
    "Plan first",
  );
  await page.getByTestId("composer-anchor-mode").click();
  await expect(page.getByTestId("composer-anchor-mode")).toHaveCount(0);

  // Explicit Revoke turns off Bypass
  await bypass.getByRole("button", { name: "Ask me again" }).click();
  await expect(page.getByTestId("composer-bypass-indicator")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ask" })).toBeVisible();

  // Open saved conversation and verify on-demand "Why this model?" receipt popover
  await page
    .getByRole("button", { name: "Show what is in Q1 Product Launch" })
    .click();
  await page
    .getByRole("button", { name: "Architecture check", exact: true })
    .click();
  const trustPill = page.getByTestId("route-trust-pill").first();
  await trustPill.click();
  const receipt = page.getByTestId("route-trust-popover");
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText("Why this model?");
  await expect(receipt.getByTestId("route-receipt-model")).toBeVisible();
  await expect(receipt.getByTestId("route-receipt-endpoint")).toContainText(
    "Local",
  );
  await expect(receipt.getByTestId("route-receipt-spend")).toContainText(
    "Free (local)",
  );
  await expect(receipt).toContainText(
    "Read-only summary routed locally to keep drafts private.",
  );
  await expect(receipt.getByTestId("route-trust-deeper-btn")).toBeVisible();
  await expect(receipt.getByTestId("route-trust-team-btn")).toBeVisible();
  await expect(receipt).toContainText("privacy and spend limits");

  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("message-why-this-model-receipt.png"),
  });

  // Escape closes receipt popover cleanly and restores focus
  await page.keyboard.press("Escape");
  await expect(receipt).toHaveCount(0);
  await expect(trustPill).toBeFocused();

  // A reply can be reported; its text goes only if that is switched on
  await page.evaluate(() => {
    const reports: unknown[] = [];
    Object.assign(window, { __reports: reports });
    Object.assign((window as unknown as { teyrin: object }).teyrin, {
      about: {
        get: async () => ({
          canReportReplies: true,
          crashes: 0,
          version: "0.10.8",
        }),
        reportReply: async (input: unknown) => {
          reports.push(input);
          return { sent: true };
        },
      },
    });
  });
  await trustPill.click();
  await receipt.getByRole("button", { name: "Report this reply" }).click();
  const report = page.getByRole("dialog", { name: "Report this reply" });
  await expect(
    report.getByRole("button", { name: "Send report" }),
  ).toBeDisabled();
  await report.getByLabel("What's wrong with it?").selectOption("wrong");
  await report.getByLabel("Anything to add?").fill("The date is wrong.");
  await expect(
    report.getByRole("switch", { name: "Include the reply" }),
  ).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("report-reply.png") });
  await report.getByRole("button", { name: "Send report" }).click();
  await page
    .getByRole("dialog", { name: "Report sent" })
    .getByRole("button", { name: "Done" })
    .click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __reports: unknown[] }).__reports,
    ),
  ).toEqual([{ note: "The date is wrong.", reason: "wrong" }]);

  // Verify Stop button shows during streaming and invokes stop
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByLabel("Message Teyrin").fill("Start a quick draft");
  await page.getByRole("button", { name: "Send message" }).click();
  const stopBtn = page.getByRole("button", { name: "Stop response" });
  await expect(stopBtn).toBeVisible();
  await stopBtn.click();

  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __p1ComposerProbe: { getStopCalled: () => boolean };
          }
        ).__p1ComposerProbe.getStopCalled(),
      ),
    )
    .toBe(true);
});

test("Projects: pin, search and archive on the list, and one row for each folder inside a project", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const projectId = "proj-unified";
    let workspaces = [
      {
        baseCommit: "abc123",
        checkpoints: [],
        createdAt: "2026-12-20T10:00:00.000Z",
        execution: "host",
        id: "ws-shared-folder",
        mode: "direct",
        name: "Teyrin App",
        projectId,
        source: {
          hostPath: "/Users/owner/dev/teyrin-app",
          kind: "folder",
          label: "Teyrin App",
        },
      },
    ];
    let linkedFolders = [
      {
        addedAt: "2026-12-20T10:00:00.000Z",
        id: "lnk-dup",
        label: "Teyrin App",
        path: "/Users/owner/dev/teyrin-app/",
      },
      {
        addedAt: "2026-12-21T10:00:00.000Z",
        id: "lnk-ref",
        label: "Design Spec",
        path: "/Users/owner/docs/design-spec",
      },
    ];
    const diffFiles = [
      {
        additions: 14,
        deletions: 3,
        displayPath: "src/renderer/Composer.tsx",
        headers: [],
        hunks: [],
        id: "d-1",
        newPath: "src/renderer/Composer.tsx",
        oldPath: "src/renderer/Composer.tsx",
        status: "modified",
      },
    ];
    const executionCalls: Array<{ id: string; target: string }> = [];
    const removeCalls: string[] = [];
    const unlinkCalls: string[] = [];

    (window as unknown as Record<string, unknown>).__p1ProjectsProbe = {
      executionCalls,
      removeCalls,
      unlinkCalls,
    };

    const projects = [
      {
        id: projectId,
        name: "Unified Workspace",
        status: "active",
        updatedAt: "2026-12-22T07:00:00.000Z",
      },
      {
        id: "proj-marketing",
        name: "Marketing Briefs",
        status: "active",
        updatedAt: "2026-12-21T07:00:00.000Z",
      },
      {
        id: "proj-old",
        name: "Legacy Archive",
        status: "archived",
        updatedAt: "2026-12-10T07:00:00.000Z",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        artifact: {
          list: async () => [
            {
              artifactId: "root-document",
              title: "Personal Garden Room.pdf",
              createdAt: "2026-12-22T06:35:00.000Z",
              format: "pdf",
              versionId: "v1",
            },
          ],
          listProject: async (id: string) =>
            id !== projectId
              ? []
              : [
                  {
                    artifactId: "art-1",
                    createdAt: "2026-12-22T06:30:00.000Z",
                    format: "pdf",
                    title: "Release Summary.pdf",
                    versionId: "v1",
                  },
                ],
        },
        chat: {
          listConversations: async () => [
            {
              id: "c-1",
              messages: [],
              pinned: false,
              projectId,
              runs: [],
              title: "Folder permissions review",
              updatedAt: "2026-12-22T07:05:00.000Z",
            },
          ],
        },
        code: {
          onChanged: () => () => undefined,
          openFolder: async () => workspaces[0],
          parsedDiff: async (wsId: string) =>
            wsId === "ws-shared-folder" ? diffFiles : [],
          remove: async (wsId: string) => {
            removeCalls.push(wsId);
            workspaces = workspaces.filter((ws) => ws.id !== wsId);
            return { workspaces };
          },
          setExecution: async (wsId: string, target: "host" | "sandbox") => {
            executionCalls.push({ id: wsId, target });
            workspaces = workspaces.map((ws) =>
              ws.id === wsId ? { ...ws, execution: target } : ws,
            );
            return { activeWorkspaceId: wsId, workspaces };
          },
          state: async () => ({
            activeWorkspaceId: workspaces[0]?.id,
            workspaces,
          }),
        },
        decisions: { list: async () => [] },
        files: { list: async () => [] },
        project: {
          getCatalogue: async () => ({
            projects,
            revision: 3,
            selectedProjectId: projectId,
          }),
        },
        projectSettings: {
          get: async () => ({
            instructions: "Use clear British English and cite sources.",
            linkedFiles: [],
            linkedFolders,
            projectId,
            updatedAt: "2026-12-22T07:00:00.000Z",
          }),
          removeLink: async (
            _pid: string,
            _kind: "file" | "folder",
            linkId: string,
          ) => {
            unlinkCalls.push(linkId);
            linkedFolders = linkedFolders.filter((f) => f.id !== linkId);
            return {
              instructions: "Use clear British English and cite sources.",
              linkedFiles: [],
              linkedFolders,
              projectId,
              updatedAt: "2026-12-22T07:10:00.000Z",
            };
          },
          save: async () => ({
            instructions: "Use clear British English and cite sources.",
            linkedFiles: [],
            linkedFolders,
            projectId,
            updatedAt: "2026-12-22T07:10:00.000Z",
          }),
        },
      },
    });
  });

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();

  // The list: pinned first, archived folded away, everything else in one grid.
  const cards = page.locator(".project-card");
  await expect(cards).toHaveCount(2);
  await page
    .locator("main")
    .getByRole("button", { name: "More actions for Marketing Briefs" })
    .click();
  await page.getByRole("menuitem", { name: "Pin to the top" }).click();
  await expect(cards.first()).toContainText("Marketing Briefs");
  await expect(page.getByText("Legacy Archive")).toBeHidden();
  await page.getByText("Archived (1)").click();
  await expect(page.getByText("Legacy Archive")).toBeVisible();

  // One folder shows once, even when it was also linked read-only.
  await cards
    .filter({ hasText: "Unified Workspace" })
    .locator(".project-card__open")
    .click();
  const rows = page.getByTestId("project-folder");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Teyrin App");
  await expect(rows.nth(0)).toContainText("1 change");
  await expect(rows.nth(0)).not.toContainText("Read-only");
  await expect(rows.nth(1)).toContainText("Read-only");
  await expect(page.getByTestId("project-documents")).toContainText(
    "Release Summary",
  );

  await expect(page.getByTestId("project-documents")).not.toContainText(
    "Personal Garden Room.pdf",
  );

  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("project-page-light.png"),
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("project-page-dark.png"),
  });
  await page.emulateMedia({ colorScheme: "light" });

  // Everything about a folder is in its own menu.
  const more = rows
    .nth(0)
    .getByRole("button", { name: "More actions for Teyrin App" });
  await more.click();
  await page
    .getByRole("menuitem", { name: /^Run commands in a sandbox/u })
    .click();
  await expect(rows.nth(0)).toContainText("Sandbox");

  // Removing it takes its duplicate link with it, and leaves the other folder.
  await more.click();
  await page.getByRole("menuitem", { name: /^Remove from project/u }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Read-only");

  await page.setViewportSize({ width: 800, height: 700 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);

  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          __p1ProjectsProbe: {
            executionCalls: Array<{ id: string; target: string }>;
            removeCalls: string[];
            unlinkCalls: string[];
          };
        }
      ).__p1ProjectsProbe,
  );
  expect(probe.executionCalls).toEqual([
    { id: "ws-shared-folder", target: "sandbox" },
  ]);
  expect(probe.removeCalls).toEqual(["ws-shared-folder"]);
  expect(probe.unlinkCalls).toEqual(["lnk-dup"]);
});
