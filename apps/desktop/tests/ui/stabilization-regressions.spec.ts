import { expect, test } from "@playwright/test";

import { openFolderPage } from "./go-to.js";

test("chat.response_reset clears prior draft text and thinking without concatenation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const saved = {
      id: "conv-reset-1",
      title: "Reset check",
      pinned: false,
      updatedAt: "2026-11-27T08:00:00.000Z",
      messages: [
        { role: "user", content: "Answer cleanly" },
        { role: "assistant", content: "Clean final reply." },
      ],
      runs: [],
    };
    let emitEvent: ((ev: unknown) => void) | undefined;
    (window as unknown as Record<string, unknown>).__pushResetFlow = () => {
      const identity = {
        attemptId: "att-1",
        conversationId: "conv-reset-1",
        requestId: "req-1",
        runId: "run-reset-1",
        streamId: "str-1",
        taskId: "task-1",
      };
      emitEvent?.({
        ...identity,
        chatEvent: { type: "chat.thinking_delta", content: "Stale thought." },
      });
      emitEvent?.({
        ...identity,
        chatEvent: { type: "chat.delta", content: "DISCARDED_DRAFT " },
      });
      emitEvent?.({
        ...identity,
        chatEvent: { type: "chat.response_reset" },
      });
      emitEvent?.({
        ...identity,
        chatEvent: { type: "chat.delta", content: "Clean final reply." },
      });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [saved],
          getConversation: async () => saved,
          delete: async () => [],
          setPinned: async () => saved,
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            emitEvent = onEvent;
            const identity = {
              attemptId: "att-1",
              conversationId: "conv-reset-1",
              requestId: "req-1",
              runId: "run-reset-1",
              streamId: "str-1",
              taskId: "task-1",
            };
            onEvent({ accepted: true, ...identity });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.getByLabel("Message Teyrin").fill("Answer cleanly");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() =>
    (window as unknown as { __pushResetFlow: () => void }).__pushResetFlow(),
  );

  await expect(page.getByText("Clean final reply.")).toBeVisible();
  await expect(page.getByText(/DISCARDED_DRAFT/)).toHaveCount(0);
  await expect(page.getByText(/Stale thought/)).toHaveCount(0);
});

test("CommandPalette resets stale query and selection when closed and reopened", async ({
  page,
}) => {
  await page.goto("/");

  await page.getByRole("button", { name: "Quick search" }).click();
  const search = page.getByLabel(
    "Search commands, chats, projects, and models",
  );
  await expect(search).toBeVisible();
  await search.fill("Settings");
  await expect(search).toHaveValue("Settings");

  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);

  await page.getByRole("button", { name: "Quick search" }).click();
  await expect(search).toBeVisible();
  await expect(search).toHaveValue("");
});

test("ApprovalCard surfaces Allow matching command and sends allow_pattern with commandPattern", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const decisions: unknown[] = [];
    let listener: ((ev: unknown) => void) | undefined;
    (window as unknown as Record<string, unknown>).__decisions = decisions;
    (window as unknown as Record<string, unknown>).__emitApproval = (
      pending: unknown[],
    ) => listener?.({ pending, sessionRules: [] });

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        approvals: {
          list: async () => [],
          sessionRules: async () => [],
          clearSessionRules: async () => [],
          onChanged: (cb: (ev: unknown) => void) => {
            listener = cb;
            return () => undefined;
          },
          decide: async (input: unknown) => {
            decisions.push(input);
            return { pending: [], resolved: true, sessionRules: [] };
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.evaluate(() => {
    (
      window as unknown as { __emitApproval: (p: unknown[]) => void }
    ).__emitApproval([
      {
        approvalId: "apr-pat-1",
        nonce: "nonce-pat-1",
        toolName: "code.run",
        title: "Run tests in sandbox",
        summary: "workspace",
        fields: [{ label: "Command", value: "pnpm test --filter desktop" }],
        payloadText: "Command: pnpm test --filter desktop",
        effectClass: "write",
        createdAt: "2026-11-27T08:00:00.000Z",
      },
    ]);
  });

  const allowPatternBtn = page.getByRole("button", {
    name: "Allow matching command",
  });
  await expect(allowPatternBtn).toBeVisible();
  await allowPatternBtn.click();

  const recorded = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__decisions,
  );
  expect(recorded).toEqual([
    {
      approvalId: "apr-pat-1",
      commandPattern: "pnpm test",
      decision: "allow_pattern",
      nonce: "nonce-pat-1",
    },
  ]);

  // Stage H3: networked command & background process extract real command pattern
  // (not destination header), render scoped grant details, and hide "Always allow".
  await page.evaluate(() => {
    (
      window as unknown as { __emitApproval: (p: unknown[]) => void }
    ).__emitApproval([
      {
        approvalId: "apr-net-1",
        nonce: "nonce-net-1",
        toolName: "code.network_run",
        title: "Run this command with network access?",
        summary: "Coding sandbox · demo",
        fields: [
          { label: "Workspace", value: "demo" },
          {
            label: "Command (with network access)",
            value: "pnpm test --filter desktop",
          },
        ],
        payloadText:
          "Coding sandbox · demo\n\nWorkspace: demo\nCommand (with network access): pnpm test --filter desktop",
        effectClass: "network",
        payloadHash: "a".repeat(64),
        scope: {
          permittedDomains: ["registry.npmjs.org"],
          workspaceId: "ws_0123456789ab",
        },
        createdAt: "2026-11-27T08:01:00.000Z",
      },
    ]);
  });

  const netCard = page.locator('[data-approval-id="apr-net-1"]');
  await expect(netCard).toBeVisible();
  await expect(netCard.getByText("Domains: registry.npmjs.org")).toBeVisible();
  await expect(netCard.getByText("Payload verified")).toBeHidden();
  await netCard.getByText("Technical details").click();
  await expect(netCard.getByText("Payload verified")).toBeVisible();
  await expect(
    netCard.getByRole("button", { name: "Always allow" }),
  ).toHaveCount(0);
  await netCard.getByRole("button", { name: "Allow matching command" }).click();

  await page.evaluate(() => {
    (
      window as unknown as { __emitApproval: (p: unknown[]) => void }
    ).__emitApproval([
      {
        approvalId: "apr-proc-1",
        nonce: "nonce-proc-1",
        toolName: "code.network_process",
        title: "Start this background process with network access?",
        summary: "Coding sandbox · demo",
        fields: [
          { label: "Workspace", value: "demo" },
          {
            label: "Background command (with network access)",
            value: "npm run dev",
          },
        ],
        payloadText:
          "Coding sandbox · demo\n\nWorkspace: demo\nBackground command (with network access): npm run dev",
        effectClass: "network",
        createdAt: "2026-11-27T08:02:00.000Z",
      },
    ]);
  });

  const procCard = page.locator('[data-approval-id="apr-proc-1"]');
  await expect(procCard).toBeVisible();
  await expect(
    procCard.getByRole("button", { name: "Always allow" }),
  ).toHaveCount(0);
  await procCard
    .getByRole("button", { name: "Allow matching command" })
    .click();

  // A command on this computer is keyed per folder; its standing permission
  // says it covers that folder (and Teyrin's worktrees inside it).
  await page.evaluate(() => {
    (
      window as unknown as { __emitApproval: (p: unknown[]) => void }
    ).__emitApproval([
      {
        approvalId: "apr-host-1",
        nonce: "nonce-host-1",
        toolName: "code.host_run:ws_0123456789ab",
        title: "Run this command on this computer?",
        summary: "This computer · demo",
        fields: [
          { label: "Folder", value: "/Users/owner/demo" },
          { label: "Command (zsh)", value: "npm test" },
        ],
        payloadText:
          "This computer · demo\n\nFolder: /Users/owner/demo\nCommand (zsh): npm test",
        effectClass: "write",
        createdAt: "2026-11-27T08:03:00.000Z",
      },
    ]);
  });
  const hostCard = page.locator('[data-approval-id="apr-host-1"]');
  await expect(hostCard).toBeVisible();
  await expect(
    hostCard.getByRole("button", { name: "Always allow in this folder" }),
  ).toBeVisible();
  await hostCard.getByRole("button", { name: "Allow once" }).click();

  const allRecorded = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__decisions,
  );
  expect(allRecorded).toEqual([
    {
      approvalId: "apr-pat-1",
      commandPattern: "pnpm test",
      decision: "allow_pattern",
      nonce: "nonce-pat-1",
    },
    {
      approvalId: "apr-net-1",
      commandPattern: "pnpm test",
      decision: "allow_pattern",
      nonce: "nonce-net-1",
    },
    {
      approvalId: "apr-proc-1",
      commandPattern: "npm run",
      decision: "allow_pattern",
      nonce: "nonce-proc-1",
    },
    {
      approvalId: "apr-host-1",
      decision: "allow_once",
      nonce: "nonce-host-1",
    },
  ]);
});

test("Context Inspector toggles exclude files and memories in preflight and chat.start and displays cost & instructions", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const preflightCalls: unknown[] = [];
    const startCalls: unknown[] = [];
    (window as unknown as Record<string, unknown>).__ctxCalls = {
      preflightCalls,
      startCalls,
    };

    const attached = {
      fileId: "file-ctx-1",
      conversationId: "conv-ctx",
      displayName: "specs.md",
      mediaType: "text/plain",
      destination: "chat_only",
      extractionStatus: "extracted",
      extractionSummary: "2 KB",
      sizeBytes: 2048,
      status: "ready",
      createdAt: "2026-11-27T08:00:00.000Z",
      updatedAt: "2026-11-27T08:00:00.000Z",
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        files: {
          list: async () => [attached],
          delete: async () => attached,
          import: async () => ({ status: "cancelled" }),
          importDropped: async () => ({ status: "imported", file: attached }),
        },
        chat: {
          listConversations: async () => [
            {
              id: "conv-ctx",
              title: "Ctx",
              pinned: false,
              updatedAt: attached.updatedAt,
              messages: [],
              runs: [],
            },
          ],
          getConversation: async () => ({
            id: "conv-ctx",
            title: "Ctx",
            pinned: false,
            updatedAt: "2026-11-27T08:00:00.000Z",
            messages: [],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
          preflight: async (input: {
            excludedFileIds?: string[];
            excludeMemory?: boolean;
          }) => {
            preflightCalls.push(input);
            return {
              activeFiles: input.excludedFileIds?.includes("file-ctx-1")
                ? []
                : ["specs.md"],
              activeMemoriesCount: input.excludeMemory ? 0 : 4,
              activeProjectInstructionsCount: 2,
              estimatedCostUsd: 0.0025,
              estimatedTokens: 980,
              routeDisplayName: "Claude Sonnet 4.5",
              supportsVision: true,
              warnings: [],
            };
          },
          start: async (input: unknown, onEvent: (ev: unknown) => void) => {
            startCalls.push(input);
            const identity = {
              attemptId: "att-1",
              conversationId: "conv-ctx",
              requestId: "req-1",
              runId: "run-ctx",
              streamId: "str-1",
              taskId: "task-1",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({ ...identity, chatEvent: { type: "chat.completed" } });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Ctx", exact: true }).click();
  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "What Teyrin will see" }).click();
  const inspector = page.getByRole("region", { name: "What Teyrin will see" });
  await expect(inspector).toContainText("$0.0025");
  await expect(inspector).toContainText("Project instructions: 2");

  await inspector.getByLabel("Include memories (4)").uncheck();
  await inspector.getByLabel("Include specs.md").uncheck();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const calls = (
          window as unknown as {
            __ctxCalls: { preflightCalls: Record<string, unknown>[] };
          }
        ).__ctxCalls.preflightCalls;
        return calls.some(
          (call) =>
            call["excludeMemory"] === true &&
            Array.isArray(call["excludedFileIds"]) &&
            (call["excludedFileIds"] as string[]).includes("file-ctx-1"),
        );
      }),
    )
    .toBe(true);

  await page.getByLabel("Message Teyrin").fill("Run with trimmed context");
  await page.getByRole("button", { name: "Send message" }).click();

  const recorded = await page.evaluate(
    () =>
      (
        window as unknown as {
          __ctxCalls: {
            preflightCalls: Record<string, unknown>[];
            startCalls: Record<string, unknown>[];
          };
        }
      ).__ctxCalls,
  );
  expect(recorded.startCalls.at(-1)).toMatchObject({
    excludeMemory: true,
    excludedFileIds: ["file-ctx-1"],
  });
});

test("Chat Code diff split-pane renders parsed diff, preserves Reviewed hunk state across rejects, strips ANSI terminal tail, and uses openExternal for links", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const openedUrls: string[] = [];
    const terminalWrites: string[] = [];
    const placements: boolean[] = [];
    const previewUrls: string[] = [];
    (window as unknown as Record<string, unknown>).__uiProbe = {
      openedUrls,
      terminalWrites,
      placements,
      previewUrls,
    };

    const hunk0 = {
      header: "@@ -1,2 +1,2 @@",
      id: "hunk_0_aaaa1111",
      index: 0,
      lines: [
        { oldLine: 1, raw: "-const a = 1;", text: "const a = 1;", type: "del" },
        { newLine: 1, raw: "+const a = 2;", text: "const a = 2;", type: "add" },
      ],
      newLines: 2,
      newStart: 1,
      oldLines: 2,
      oldStart: 1,
      rawPatch: "",
    };
    const hunk1 = {
      header: "@@ -20,2 +20,2 @@",
      id: "hunk_1_bbbb2222",
      index: 1,
      lines: [
        {
          oldLine: 20,
          raw: "-const b = 1;",
          text: "const b = 1;",
          type: "del",
        },
        {
          newLine: 20,
          raw: "+const b = 3;",
          text: "const b = 3;",
          type: "add",
        },
      ],
      newLines: 2,
      newStart: 20,
      oldLines: 2,
      oldStart: 20,
      rawPatch: "",
    };
    let hunks = [hunk0, hunk1];

    const workspace = {
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_split_1",
      projectId: "project_split_fixture",
      mode: "sandbox",
      name: "demo-repo",
      source: { kind: "folder", label: "demo-repo" },
    };

    const conv = {
      id: "conv-link-1",
      title: "Link & Code chat",
      pinned: false,
      updatedAt: "2026-11-27T08:00:00.000Z",
      messages: [
        { id: "u-1", role: "user", content: "Check docs" },
        {
          id: "a-1",
          role: "assistant",
          content: "See [Example Docs](https://example.com/docs) for details.",
        },
      ],
      runs: [
        {
          runId: "run-link-1",
          attemptId: "att-1",
          assistantMessageId: "a-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [],
          toolSteps: [
            {
              id: "check-one",
              name: "code.test",
              label: "Run project tests",
              phase: "completed",
              status: "completed",
              outputPreview: "The tests passed.",
              round: 1,
            },
          ],
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        openExternal: async (url: string) => {
          openedUrls.push(url);
          return { opened: true };
        },
        browserPane: (() => {
          let state = {
            canGoBack: false,
            canGoForward: false,
            controlled: false,
            tabs: [] as unknown[],
          };
          return {
            act: async (action: { kind: string; url?: string }) => {
              if (action.kind === "navigate") {
                previewUrls.push(action.url!);
                state = {
                  ...state,
                  tabs: [
                    {
                      active: true,
                      id: "tab_fixture",
                      loading: false,
                      title: "Fixture",
                      url: action.url,
                    },
                  ],
                };
              }
              return state;
            },
            getState: async () => state,
            onChanged: () => () => undefined,
            pickElement: async () => "#fixture-title",
            setBounds: async (bounds: { width: number } | null) => {
              placements.push(bounds !== null && bounds.width > 200);
            },
          };
        })(),
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "project_split_fixture",
                name: "Split fixture",
                status: "active",
              },
            ],
            revision: 1,
            selectedProjectId: "project_split_fixture",
          }),
        },
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
          delete: async () => [],
          setPinned: async () => conv,
        },
        code: {
          state: async () => ({
            activeWorkspaceId: workspace.id,
            workspaces: [workspace],
          }),
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [
            {
              additions: hunks.length,
              deletions: hunks.length,
              displayPath: "src/app.ts",
              headers: [],
              hunks,
              id: "file_app",
              newPath: "src/app.ts",
              oldPath: "src/app.ts",
              status: "modified",
            },
          ],
          revertHunk: async (_id: string, _path: string, hunkIndex: number) => {
            hunks = hunks
              .filter((_, idx) => idx !== hunkIndex)
              .map((h, idx) => ({
                ...h,
                id: `hunk_${idx}_shifted`,
                index: idx,
                header: `@@ -18,2 +18,2 @@`,
              }));
            return "Reverted hunk.";
          },
          revertFile: async () => "Reverted file.",
          terminalBuffer: async () => ({
            buffer: "\u001b[32mPASS\u001b[0m all tests green\n",
            running: false,
          }),
          terminalStart: async (id: string) => ({
            reused: false,
            running: id === workspace.id,
            workspaceId: id,
          }),
          terminalStop: async (id: string) => id === workspace.id,
          terminalWrite: async (id: string, data: string) => {
            if (id !== workspace.id) throw new Error("Wrong terminal scope");
            terminalWrites.push(data);
          },
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "Link & Code chat", exact: true })
    .click();

  // Left-clicking markdown link routes to window.teyrin.openExternal
  await page.getByRole("link", { name: "Example Docs" }).click();

  // Open Chat <-> Code split-pane
  const codeDiffToggle = page.getByRole("button", {
    name: "Open changes",
  });
  await expect(codeDiffToggle).toBeVisible();
  await codeDiffToggle.click();

  const pane = page.getByRole("complementary", {
    name: /Changes · demo-repo/,
  });
  await expect(pane).toBeVisible();
  await expect(pane).toContainText("src/app.ts");
  const diffTab = pane.getByRole("tab", { name: /^Changes/u });
  await pane.getByRole("tab", { name: "Tests" }).click();
  await expect(pane.getByRole("tabpanel")).toContainText("Run project tests");
  await expect(pane.getByRole("tabpanel")).toContainText("Passed");
  await page.keyboard.press("ArrowRight");
  await expect(pane.getByRole("tab", { name: "Terminal" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // ANSI codes stripped from terminal tail
  const termTail = pane.getByRole("region", { name: "Workspace terminal" });
  await expect(termTail).toContainText("PASS all tests green");
  await expect(termTail).not.toContainText("[32m");
  await termTail.getByRole("button", { name: "Start sandbox shell" }).click();
  await termTail
    .getByRole("textbox", { name: "Terminal command" })
    .fill("node --version");
  await termTail.getByRole("button", { name: "Run command" }).click();
  await termTail.getByRole("button", { name: "Ctrl+C", exact: true }).click();
  await termTail.getByRole("button", { name: "Stop shell" }).click();
  await expect(
    termTail.getByRole("button", { name: "Start sandbox shell" }),
  ).toBeVisible();
  await pane.getByRole("tab", { name: "Browser" }).click();
  await pane
    .getByRole("textbox", { name: "Web address" })
    .fill("http://127.0.0.1:3000/");
  await pane.getByRole("textbox", { name: "Web address" }).press("Enter");
  // The page is placed over the panel, and moved away under the palette.
  const lastPlacement = () =>
    page.evaluate(() =>
      (
        window as unknown as { __uiProbe: { placements: boolean[] } }
      ).__uiProbe.placements.at(-1),
    );
  await expect.poll(lastPlacement).toBe(true);
  await page.keyboard.press("ControlOrMeta+k");
  await expect.poll(lastPlacement).toBe(false);
  await page.keyboard.press("Escape");
  await expect.poll(lastPlacement).toBe(true);
  await pane.getByRole("button", { name: "Pick element for chat" }).click();
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(
    /Review note for "#fixture-title"/u,
  );
  const resizer = pane.getByRole("separator", {
    name: "Resize workspace panel",
  });
  await resizer.press("ArrowRight");
  await expect(resizer).toHaveAttribute("aria-valuenow", "536");
  await diffTab.click();
  const lineNote = pane
    .getByRole("button", { name: /^Comment on src\/app\.ts:/u })
    .last();
  await lineNote.focus();
  await lineNote.press("Enter");
  await pane
    .getByRole("textbox", { name: "Review note" })
    .fill("Explain the boundary condition.");
  await pane.getByRole("button", { name: "Add to chat draft" }).click();
  await expect(page.getByLabel("Message Teyrin")).toHaveValue(
    /Review note for "src\/app\.ts:20"\nExplain the boundary condition\./u,
  );

  // Mark hunk 1 as Reviewed, then reject hunk 0 -> hunk 1 keeps Reviewed state!
  const reviewedBtns = pane
    .locator(".code-diff-hunk__actions")
    .getByRole("button", { name: "Reviewed" });
  await expect(reviewedBtns).toHaveCount(2);
  await reviewedBtns.nth(1).click();
  await expect(reviewedBtns.nth(1)).toHaveAttribute("aria-pressed", "true");

  await pane.getByRole("button", { name: "Discard section" }).first().click();
  await pane.getByRole("button", { name: "Discard this section" }).click();
  await expect(reviewedBtns).toHaveCount(1);
  await expect(reviewedBtns.first()).toHaveAttribute("aria-pressed", "true");

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__uiProbe,
  );
  expect(probe).toMatchObject({
    openedUrls: ["https://example.com/docs"],
    terminalWrites: ["node --version\n", "\x03"],
    previewUrls: ["http://127.0.0.1:3000/"],
  });
});

test("Sidebar collapses Recent chats (persisted) and supports multi-select bulk delete", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const deletedIds: string[] = [];
    let conversations = [
      {
        id: "c-1",
        title: "First chat",
        pinned: false,
        updatedAt: "2026-11-27T08:00:00.000Z",
        messages: [{ role: "user", content: "Hello 1" }],
        runs: [],
      },
      {
        id: "c-2",
        title: "Second chat",
        pinned: false,
        updatedAt: "2026-11-27T08:01:00.000Z",
        messages: [{ role: "user", content: "Hello 2" }],
        runs: [],
      },
      {
        id: "c-3",
        title: "Third chat",
        pinned: false,
        updatedAt: "2026-11-27T08:02:00.000Z",
        messages: [{ role: "user", content: "Hello 3" }],
        runs: [],
      },
    ];
    (window as unknown as Record<string, unknown>).__deletedIds = deletedIds;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => conversations,
          getConversation: async (id: string) =>
            conversations.find((c) => c.id === id) ?? conversations[0],
          delete: async (id: string) => {
            deletedIds.push(id);
            conversations = conversations.filter((c) => c.id !== id);
            return conversations;
          },
          setPinned: async () => conversations[0],
        },
      },
    });
  });

  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "First chat", exact: true }),
  ).toBeVisible();

  // Open First chat so we verify deleting the active chat clears it cleanly
  await page.getByRole("button", { name: "First chat", exact: true }).click();
  await expect(page.getByText("Hello 1")).toBeVisible();

  // 1. Collapse and expand Recent chats section
  const recentToggle = page.getByRole("button", { name: "Recent chats" });
  await expect(recentToggle).toHaveAttribute("aria-expanded", "true");
  await recentToggle.click();
  await expect(recentToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByLabel("Filter chats")).toHaveCount(0);

  // Persisted across reload
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Recent chats" }),
  ).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Recent chats" }).click();
  await expect(
    page.getByRole("button", { name: "Recent chats" }),
  ).toHaveAttribute("aria-expanded", "true");

  // Re-open First chat
  await page.getByRole("button", { name: "First chat", exact: true }).click();
  await expect(page.getByText("Hello 1")).toBeVisible();

  // 2. Multi-select First chat + Second chat and bulk delete
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByLabel("Select First chat").check();
  await page.getByLabel("Select Second chat").check();
  await page.getByRole("button", { name: "Delete (2)" }).click();
  await page.getByRole("button", { name: "Confirm (2)" }).click();

  await expect(
    page.getByRole("button", { name: "First chat", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Second chat", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Third chat", exact: true }),
  ).toBeVisible();
  // Active conversation was deleted -> back to welcome screen
  await expect(
    page.getByRole("heading", { name: "What are we working on?" }),
  ).toBeVisible();

  const deleted = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__deletedIds,
  );
  expect(deleted).toEqual(["c-1", "c-2"]);
});

test("every chat can be reached, and Select all only picks chats on screen", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const chats = Array.from({ length: 150 }, (_, index) => ({
      id: `c-${index}`,
      messages: [],
      pinned: false,
      projectId: null,
      runs: [],
      title: `Saved chat ${index}`,
      updatedAt: new Date(Date.now() - index * 60_000).toISOString(),
    }));
    Object.assign(window, {
      teyrin: { chat: { listConversations: async () => chats } },
    });
  });
  await page.goto("/");
  const row = (index: number) =>
    page.getByRole("button", { name: `Saved chat ${index}`, exact: true });
  await expect(row(59)).toHaveCount(1);
  await expect(row(60)).toHaveCount(0);

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "Select all" }).click();
  await expect(page.getByRole("button", { name: "Delete (60)" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  const older = page.getByRole("button", { name: "Show older chats" });
  await older.click();
  await expect(row(119)).toHaveCount(1);
  await older.click();
  await expect(row(149)).toHaveCount(1);
  await expect(older).toHaveCount(0);
});

test("CodeTerminalPane strips ANSI, supports Ctrl+C, empty Enter newline, and live exit events", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const writes: string[] = [];
    let termListener: ((ev: unknown) => void) | undefined;
    (window as unknown as Record<string, unknown>).__termProbe = { writes };
    (window as unknown as Record<string, unknown>).__emitTerm = (ev: unknown) =>
      termListener?.(ev);

    const ws = {
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_term_1",
      mode: "sandbox",
      name: "term-repo",
      source: { kind: "folder", label: "term-repo" },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        code: {
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          onChanged: () => () => undefined,
          onTerminalOutput: (cb: (ev: unknown) => void) => {
            termListener = cb;
            return () => undefined;
          },
          diff: async () => "",
          parsedDiff: async () => [],
          terminalBuffer: async () => ({
            buffer: "\u001b[31mError\u001b[0m line\n",
            running: true,
          }),
          terminalStart: async () => ({
            reused: false,
            running: true,
            workspaceId: ws.id,
          }),
          terminalStop: async () => true,
          terminalWrite: async (_id: string, data: string) => {
            writes.push(data);
          },
          processesList: async () => [
            {
              command: "npm run dev",
              id: "proc-live-1",
              label: "Dev server",
              network: false,
              startedAt: "2026-11-27T08:00:00.000Z",
              status: "running",
              workspaceId: ws.id,
            },
          ],
        },
      },
    });
  });

  await page.goto("/");
  await openFolderPage(page, "term-repo");
  await page.getByRole("tab", { name: "Terminal" }).click();

  const output = page.getByLabel("Terminal output");
  await expect(output).toContainText("Error line");
  await expect(output).not.toContainText("[31m");

  // Ctrl+C sends \x03 and Enter on empty input sends \n
  await page.getByRole("button", { name: "Interrupt (Ctrl+C)" }).click();
  await page.getByLabel("Terminal command").focus();
  await page.keyboard.press("Enter");

  // Live shell exit event flips badge to Terminal stopped
  await expect(page.getByText("Terminal running")).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { __emitTerm: (ev: unknown) => void }).__emitTerm({
      at: "2026-11-27T08:05:00.000Z",
      chunk: "",
      exited: true,
      source: "status",
      stream: "stdout",
      workspaceId: "ws_term_1",
    }),
  );
  await expect(page.getByText("Terminal stopped")).toBeVisible();

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__termProbe,
  );
  expect(probe).toEqual({ writes: ["\x03", "\n"] });
});

test("pasted images warn on non-vision models, upload before chat.start, and steer shows when guidance was rejected", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const events: string[] = [];
    const renamed: Array<{ id: string; title: string }> = [];
    let convs = [
      {
        id: "conv-img-1",
        title: "Original title",
        pinned: false,
        updatedAt: "2026-11-27T08:00:00.000Z",
        messages: [],
        runs: [],
      },
    ];
    (window as unknown as Record<string, unknown>).__imgProbe = {
      events,
      renamed,
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        files: {
          list: async () => [],
          delete: async () => ({}),
          import: async () => ({ status: "cancelled" }),
          importDropped: async () => ({ status: "imported" }),
          importPastedImage: async (input: { name: string }) => {
            events.push(`upload:${input.name}`);
            return {
              conversationId: "conv-img-1",
              file: {
                fileId: "img-1",
                displayName: input.name,
                mediaType: "image/png",
                destination: "chat_only",
                extractionStatus: "extracted",
                sizeBytes: 68,
                status: "ready",
                createdAt: "2026-11-27T08:00:00.000Z",
                updatedAt: "2026-11-27T08:00:00.000Z",
              },
              status: "imported",
            };
          },
        },
        chat: {
          listConversations: async () => convs,
          getConversation: async () => convs[0],
          delete: async () => [],
          setPinned: async () => convs[0],
          rename: async (id: string, title: string) => {
            renamed.push({ id, title });
            convs = convs.map((c) => (c.id === id ? { ...c, title } : c));
          },
          steer: async () => false,
          preflight: async () => ({
            activeFiles: [],
            activeMemoriesCount: 0,
            estimatedTokens: 20,
            routeDisplayName: "Text-only model",
            supportsVision: false,
            warnings: [],
          }),
          start: async (
            input: { prompt: string },
            onEvent: (ev: unknown) => void,
          ) => {
            events.push(`start:${input.prompt}`);
            const identity = {
              attemptId: "att-1",
              conversationId: "conv-img-1",
              requestId: "req-1",
              runId: "run-img-1",
              streamId: "str-1",
              taskId: "task-1",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.delta", content: "Streaming…" },
            });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  // Rename conversation persists via window.teyrin.chat.rename
  await page
    .locator(".sidebar__chat-row", { hasText: "Original title" })
    .hover();
  await page.getByRole("button", { name: "Rename Original title" }).click();
  const renameInput = page.getByLabel("Rename Original title");
  await renameInput.fill("Persisted title");
  await renameInput.press("Enter");
  await expect(
    page.getByRole("button", { name: "Persisted title", exact: true }),
  ).toBeVisible();

  // Paste an image into composer -> shows non-vision warning before send
  const composer = page.getByLabel("Message Teyrin");
  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    dt.items.add(new File([bytes], "shot.png", { type: "image/png" }));
    const ev = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(ev);
  });
  await expect(page.getByText("shot.png")).toBeVisible();
  await expect(page.getByText(/does not support image inputs/i)).toBeVisible();

  await composer.fill("Inspect this screenshot");
  await page.getByRole("button", { name: "Send message" }).click();

  // Mid-run steering says the reply ended when steer() returns false
  const steerInput = page.getByLabel("Message Teyrin");
  await expect(page.getByLabel("Stop response")).toBeVisible();
  await steerInput.fill("Focus on header");
  await page.getByRole("button", { name: "Add guidance" }).click();
  await expect(page.getByText("That reply had already ended.")).toBeVisible();
  await expect(steerInput).toHaveValue("Focus on header");

  const probe = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__imgProbe,
  );
  expect(probe).toEqual({
    events: ["upload:shot.png", "start:Inspect this screenshot"],
    renamed: [{ id: "conv-img-1", title: "Persisted title" }],
  });
});

test("AutomationsView Open in chat opens a fresh Chat pre-filled with the briefing summary", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const schedule = {
      scheduleId: "sched-brief-1",
      name: "Morning executive brief",
      prompt: "Summarise unread emails and today's meetings.",
      status: "active",
      revision: 1,
      taskCapability: "analyse",
      timeZone: "Europe/London",
      cadence: { kind: "daily", localTime: "08:00" },
      budget: {
        maxCostUsdCentsPerRun: 25,
        maxDurationMs: 300_000,
        maxRunsPerDay: 1,
      },
      nextRunAt: "2026-11-28T08:00:00.000Z",
      history: [
        {
          runId: "run-brief-1",
          startedAt: "2026-11-27T08:00:00.000Z",
          completedAt: "2026-11-27T08:00:12.000Z",
          occurrenceAt: "2026-11-27T08:00:00.000Z",
          status: "completed",
          costUsdCents: 2,
        },
      ],
    };
    const logs = [
      {
        attemptCount: 1,
        completedAt: "2026-11-27T08:00:12.000Z",
        conversationId: "scheduled_run-brief-1",
        costUsdCents: 2,
        durationMs: 12_000,
        occurrenceAt: "2026-11-27T08:00:00.000Z",
        outputSummary:
          "3 priority emails from Alex and 2 afternoon design reviews.",
        plainEnglishSummary: "Morning executive brief completed in 12s.",
        runId: "run-brief-1",
        scheduleId: "sched-brief-1",
        scheduleName: "Morning executive brief",
        startedAt: "2026-11-27T08:00:00.000Z",
        status: "completed",
      },
      {
        attemptCount: 1,
        completedAt: "2026-11-26T08:00:05.000Z",
        costUsdCents: 0,
        durationMs: 5_000,
        errorMessage: "Provider timed out.",
        occurrenceAt: "2026-11-26T08:00:00.000Z",
        plainEnglishSummary: "Morning executive brief failed.",
        runId: "run-brief-0",
        scheduleId: "sched-brief-1",
        scheduleName: "Morning executive brief",
        startedAt: "2026-11-26T08:00:00.000Z",
        status: "failed",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => null,
          delete: async () => [],
          setPinned: async () => ({}),
        },
        schedule: {
          list: async () => [schedule],
          runLogs: async () => logs,
          create: async () => schedule,
          pause: async () => schedule,
          resume: async () => schedule,
          delete: async () => schedule,
          runNow: async () => logs[0],
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  await page.getByRole("button", { name: /^Morning executive brief/u }).click();
  await expect(
    page.getByText(
      "3 priority emails from Alex and 2 afternoon design reviews.",
    ),
  ).toBeVisible();
  const openInChatButtons = page.getByRole("button", {
    name: "Talk about this",
  });
  await expect(openInChatButtons).toHaveCount(1);

  await openInChatButtons.first().click();

  const composer = page.getByLabel("Message Teyrin");
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue(
    /Following up on my "Morning executive brief" briefing:/u,
  );
  await expect(composer).toHaveValue(
    /> 3 priority emails from Alex and 2 afternoon design reviews\./u,
  );
});

test("model picker stays clear of the top header and cleans automations summaries", async ({
  page,
}) => {
  const hardCutSummary =
    "## Summary - **Owner-approved** direct host worktree verification runs cleanly across isolated repositories and keeps every single check deterministic directly on th";

  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript((summaryText) => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => null,
          delete: async () => [],
          setPinned: async () => ({}),
        },
        models: {
          list: async () => ({
            catalogue: Array.from({ length: 12 }, (_, idx) => ({
              id: `openrouter/model-${idx}`,
              label: `Model ${idx}`,
              providerId: "openrouter",
              providerName: "OpenRouter",
            })),
            defaultRoute: "auto",
            routes: Array.from({ length: 12 }, (_, idx) => ({
              id: `openrouter/model-${idx}`,
              label: `Model ${idx}`,
              providerId: "openrouter",
              providerName: "OpenRouter",
            })),
          }),
        },
        proactive: {
          getState: async () => ({
            activeItems: [
              {
                createdAt: "2026-12-23T10:00:00.000Z",
                fingerprint: "fp-1",
                id: "pro-1",
                severity: "important",
                source: "github",
                status: "active",
                summary: summaryText,
                title:
                  "TheYorkshireCoder/Teyrin #97: Native coding reliability",
              },
            ],
            auditTrail: [],
            config: {
              enabled: true,
              intervalMinutes: 30,
              monitors: {
                calendar: false,
                email: false,
                github: true,
                watchedUrls: [],
              },
              paused: false,
              quietHoursEnabled: false,
              quietHoursEnd: "08:00",
              quietHoursStart: "22:00",
            },
            items: [
              {
                createdAt: "2026-12-23T10:00:00.000Z",
                fingerprint: "fp-1",
                id: "pro-1",
                severity: "important",
                source: "github",
                status: "active",
                summary: summaryText,
                title:
                  "TheYorkshireCoder/Teyrin #97: Native coding reliability",
              },
            ],
            recentRuns: [],
          }),
        },
        schedule: {
          list: async () => [],
          runLogs: async () => [],
        },
      },
    });
  }, hardCutSummary);

  await page.goto("/");
  await page.locator("[data-model-picker]").click();
  const searchInput = page.getByLabel("Search models");
  await expect(searchInput).toBeVisible();
  const inputBox = await searchInput.boundingBox();
  expect(inputBox).not.toBeNull();
  expect(inputBox!.y).toBeGreaterThanOrEqual(52);

  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  const card = page.getByTestId("needs-you").first();
  await expect(card).toBeVisible();
  await expect(card).not.toContainText("## Summary");
  await expect(card).not.toContainText("**Owner-approved**");
  await expect(card).toContainText(
    "Summary - Owner-approved direct host worktree verification runs cleanly across isolated repositories and keeps every single check deterministic directly on…",
  );
});
