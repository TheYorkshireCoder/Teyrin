import { expect, test, type Locator } from "@playwright/test";

import { openFolderPage } from "./ui/go-to.js";

test("renders the modern dark workspace shell without legacy clutter", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");

  await expect(
    page.getByRole("heading", { name: "What are we working on?" }),
  ).toBeVisible();

  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("button")).toHaveText([
    "Projects",
    "Automations",
    "Private",
  ]);
  await expect(
    page.getByRole("button", { exact: true, name: "Settings" }),
  ).toBeVisible();
  await expect(nav.getByRole("button", { name: "Skills" })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Code" })).toHaveCount(0);

  // Zero legacy enterprise clutter
  await expect(
    nav.getByRole("button", { name: "Mission Control" }),
  ).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Workspaces" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show evidence" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Work", exact: true }),
  ).toHaveCount(0);

  await expect(page).toHaveScreenshot("workspace-shell.png", {
    maxDiffPixels: 500,
  });
});

test("renders the modern light workspace shell baseline", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");

  await expect(
    page.getByRole("heading", { name: "What are we working on?" }),
  ).toBeVisible();
  await expect(page).toHaveScreenshot("workspace-shell-light.png", {
    maxDiffPixels: 500,
  });
});

test("supports keyboard navigation and collapsible sidebar", async ({
  page,
}) => {
  await page.goto("/");

  const nav = page.getByRole("navigation", { name: "Primary" });
  await nav.getByRole("button", { name: "Automations" }).focus();
  await page.keyboard.press("ArrowUp");
  await expect(nav.getByRole("button", { name: "Projects" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();

  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-sidebar-collapsed",
    "true",
  );
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-sidebar-collapsed",
    "false",
  );
});

test("streams rich markdown, thinking, tool steps, citations, copy, steer, stop and retry", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const controls: {
      steered: Array<{ runId: string; note: string }>;
      stopped: boolean;
      retried: string[];
      copiedText: string;
    } = { steered: [], stopped: false, retried: [], copiedText: "" };
    (window as unknown as Record<string, unknown>).__testControls = controls;

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          controls.copiedText = text;
        },
      },
    });

    let startCall = 0;
    const savedConversation = {
      id: "conv-rich-1",
      title: "Architecture summary",
      pinned: false,
      updatedAt: "2026-11-26T12:00:00.000Z",
      messages: [
        { role: "user", content: "Summarise the build plan" },
        {
          role: "assistant",
          content:
            "## Summary [[cite:cite-1]]\n\n| Area | Status |\n| --- | --- |\n| UI | Ready |\n\n```ts\nconst answer = 42;\n```\n",
        },
      ],
      runs: [
        {
          runId: "run-rich-1",
          attemptId: "att-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          thinking: "Inspecting project notes and verifying counts.",
          toolSteps: [
            {
              id: "step-1",
              name: "files.search",
              label: "Searched project files",
              phase: "completed",
              status: "completed",
              argsPreview: '{"query":"build plan"}',
              outputPreview: "Found 2 matching notes.",
              durationMs: 42,
              round: 1,
            },
          ],
          citations: [
            {
              classification: "internal",
              locator: "https://docs.example.com/plan",
              title: "Build Plan Doc",
            },
          ],
          artifacts: [],
          route: {
            providerId: "anthropic",
            model: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            reason: "Best fit",
          },
          usage: {
            promptTokens: 120,
            completionTokens: 64,
            costUsd: 0.0042,
            model: "claude-sonnet-4-5",
            provider: "anthropic",
          },
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () =>
            startCall > 0 ? [savedConversation] : [],
          getConversation: async () => savedConversation,
          delete: async () => [],
          setPinned: async () => savedConversation,
          steer: async (runId: string, note: string) => {
            controls.steered.push({ runId, note });
            return true;
          },
          retry: async (runId: string, onEvent: (ev: unknown) => void) => {
            controls.retried.push(runId);
            const identity = {
              attemptId: "att-retry",
              conversationId: "conv-rich-1",
              requestId: "req-retry",
              runId,
              streamId: "str-retry",
              taskId: "task-retry",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.delta", content: "Recovered cleanly." },
            });
            onEvent({ ...identity, chatEvent: { type: "chat.completed" } });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
          start: async (
            input: { prompt: string },
            onEvent: (ev: unknown) => void,
          ) => {
            startCall += 1;
            const identity = {
              attemptId: `att-${startCall}`,
              conversationId: "conv-rich-1",
              requestId: `req-${startCall}`,
              runId: `run-rich-${startCall}`,
              streamId: `str-${startCall}`,
              taskId: `task-${startCall}`,
            };
            onEvent({ accepted: true, ...identity });

            if (input.prompt.includes("Hold open")) {
              onEvent({
                ...identity,
                chatEvent: {
                  type: "chat.thinking_delta",
                  content: "Checking details…",
                },
              });
              onEvent({
                ...identity,
                chatEvent: {
                  type: "chat.delta",
                  content: "Working on it…",
                },
              });
              return {
                dispose: () => undefined,
                identity,
                stop: async () => {
                  controls.stopped = true;
                  onEvent({
                    ...identity,
                    error: "Stopped by owner.",
                  });
                  return true;
                },
              };
            }

            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.routed",
                route: {
                  provider: "anthropic",
                  model: "claude-sonnet-4-5",
                  profileId: "anthropic",
                  reason: "Selected route",
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.thinking_delta",
                content: "Inspecting project notes and verifying counts.",
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.tool_progress",
                toolProgress: {
                  id: "step-1",
                  toolName: "files.search",
                  label: "Searched project files",
                  phase: "completed",
                  status: "completed",
                  argsPreview: '{"query":"build plan"}',
                  outputPreview: "Found 2 matching notes.",
                  durationMs: 42,
                  round: 1,
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.citation",
                citation: {
                  citation: {
                    classification: "internal",
                    locator: "https://docs.example.com/plan",
                    title: "Build Plan Doc",
                  },
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.delta",
                content:
                  "## Summary [[cite:cite-1]]\n\n| Area | Status |\n| --- | --- |\n| UI | Ready |\n\n```ts\nconst answer = 42;\n```\n",
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.completed",
                usage: {
                  promptTokens: 120,
                  completionTokens: 64,
                  costUsd: 0.0042,
                  model: "claude-sonnet-4-5",
                  provider: "anthropic",
                },
              },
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
  const box = page.getByLabel("Message Teyrin");
  await box.fill("Summarise the build plan");
  await page.getByRole("button", { name: "Send message" }).click();

  await expect(page.getByText("Thought process")).toBeVisible();
  // A finished reply folds its steps away until they are asked for.
  await expect(page.getByText("Searched project files")).toBeHidden();
  await page.locator(".tool-steps-group__summary").click();
  await expect(page.getByText("Searched project files")).toBeVisible();
  await expect(page.locator("table.md-table")).toContainText("Ready");
  await expect(
    page.getByRole("button", { name: "Answered by claude-sonnet-4-5" }),
  ).toBeVisible();
  await expect(page.getByText("$0.0042")).toBeVisible();

  // Copy code block
  await page.locator(".md-copy-btn").click();
  await expect(page.locator(".md-copy-btn")).toContainText("Copied");

  // Click inline citation chip -> opens Sources split pane
  await page.locator(".md-cite-chip").click();
  const sourcesPane = page.getByRole("complementary", { name: "Sources" });
  await expect(sourcesPane).toBeVisible();
  await expect(sourcesPane).toContainText("Build Plan Doc");

  // Streaming steer + stop + retry
  await box.fill("Hold open for steering");
  await page.getByRole("button", { name: "Send message" }).click();
  const steerInput = page.getByLabel("Message Teyrin");
  await expect(steerInput).toBeVisible();
  await steerInput.fill("Keep it brief");
  await page.getByRole("button", { name: "Add guidance" }).click();
  await page.getByRole("button", { name: "Stop response" }).click();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();

  const controls = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__testControls,
  );
  expect(controls).toMatchObject({
    stopped: true,
    steered: [{ note: "Keep it brief" }],
    copiedText: "const answer = 42;",
  });
});

test("supports concurrent background streaming across chat switches", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const convA = {
      id: "conv-a",
      title: "Chat Alpha",
      pinned: false,
      updatedAt: "2026-11-26T12:00:00.000Z",
      messages: [{ role: "user", content: "Hello Alpha" }],
      runs: [],
    };
    const convB = {
      id: "conv-b",
      title: "Chat Beta",
      pinned: false,
      updatedAt: "2026-11-26T11:55:00.000Z",
      messages: [
        { role: "user", content: "Hello Beta" },
        { role: "assistant", content: "Beta static reply." },
      ],
      runs: [],
    };
    let pushAlphaChunk: ((text: string) => void) | undefined;
    (window as unknown as Record<string, unknown>).__pushAlpha = (t: string) =>
      pushAlphaChunk?.(t);

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [convA, convB],
          getConversation: async (id: string) =>
            id === "conv-a" ? convA : convB,
          delete: async () => [],
          setPinned: async () => convA,
          start: async (
            input: { conversationId?: string },
            onEvent: (ev: unknown) => void,
          ) => {
            const identity = {
              attemptId: "att-a",
              conversationId: input.conversationId ?? "conv-a",
              requestId: "req-a",
              runId: "run-a",
              streamId: "str-a",
              taskId: "task-a",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.delta", content: "Alpha part 1. " },
            });
            pushAlphaChunk = (text: string) => {
              onEvent({
                ...identity,
                chatEvent: { type: "chat.delta", content: text },
              });
            };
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
  await page.getByRole("button", { name: "Chat Alpha", exact: true }).click();
  await page.getByLabel("Message Teyrin").fill("Keep streaming");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Alpha part 1.")).toBeVisible();

  // Switch to Chat Beta while Chat Alpha continues streaming in background
  await page.getByRole("button", { name: "Chat Beta", exact: true }).click();
  await expect(page.getByText("Beta static reply.")).toBeVisible();
  await expect(page.locator(".sidebar__stream-dot")).toBeVisible();

  // Push background chunk to Alpha while viewing Beta
  await page.evaluate(() =>
    (window as unknown as { __pushAlpha: (t: string) => void }).__pushAlpha(
      "Alpha part 2 while away!",
    ),
  );

  // Switch back to Chat Alpha and confirm nothing was lost
  await page.getByRole("button", { name: "Chat Alpha", exact: true }).click();
  await expect(
    page.getByText("Alpha part 1. Alpha part 2 while away!"),
  ).toBeVisible();
});

test("renders non-blocking inline approval cards with Allow/Deny and cross-chat banner", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const decisions: Array<{
      approvalId: string;
      nonce: string;
      decision: string;
    }> = [];
    let listener: ((ev: unknown) => void) | undefined;
    (window as unknown as Record<string, unknown>).__approvalDecisions =
      decisions;
    (window as unknown as Record<string, unknown>).__emitApprovals = (
      pending: unknown[],
    ) => {
      listener?.({ pending, sessionRules: [] });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [
            {
              id: "conv-other",
              title: "Other active chat",
              pinned: false,
              updatedAt: "2026-11-26T12:00:00.000Z",
              messages: [{ role: "user", content: "Send email" }],
              runs: [],
            },
          ],
          getConversation: async () => ({
            id: "conv-other",
            title: "Other active chat",
            pinned: false,
            updatedAt: "2026-11-26T12:00:00.000Z",
            messages: [{ role: "user", content: "Send email" }],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
        },
        approvals: {
          list: async () => [],
          sessionRules: async () => [],
          clearSessionRules: async () => [],
          onChanged: (cb: (ev: unknown) => void) => {
            listener = cb;
            return () => undefined;
          },
          decide: async (input: {
            approvalId: string;
            nonce: string;
            decision: string;
          }) => {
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
      window as unknown as { __emitApprovals: (p: unknown[]) => void }
    ).__emitApprovals([
      {
        approvalId: "apr-1",
        nonce: "nonce-xyz-123",
        toolName: "github.create_comment",
        title: "Post comment on PR #42",
        summary: "github.com/owner/repo#42",
        payloadText: "Exact untruncated body: LGTM, shipping now.",
        effectClass: "external",
        createdAt: "2026-11-26T12:00:00.000Z",
      },
      {
        approvalId: "apr-2",
        conversationId: "conv-other",
        nonce: "nonce-other-456",
        toolName: "google.send_email",
        title: "Send email to team",
        summary: "team@example.com",
        payloadText: "Subject: Update",
        effectClass: "external",
        createdAt: "2026-11-26T12:00:01.000Z",
      },
    ]);
  });

  await expect(page.getByText("Post comment on PR #42")).toBeVisible();
  await expect(
    page.getByText("Exact untruncated body: LGTM, shipping now."),
  ).toBeVisible();
  await expect(
    page.getByText("Approval waiting in another chat: Send email to team"),
  ).toBeVisible();

  await page.getByRole("button", { name: "Allow once" }).click();

  // Emit a second approval to verify Deny
  await page.evaluate(() => {
    (
      window as unknown as { __emitApprovals: (p: unknown[]) => void }
    ).__emitApprovals([
      {
        approvalId: "apr-deny",
        nonce: "nonce-deny-999",
        toolName: "code.network_run",
        title: "Run curl request",
        summary: "api.example.com",
        payloadText: "curl https://api.example.com",
        effectClass: "network",
        createdAt: "2026-11-26T12:00:05.000Z",
      },
    ]);
  });
  await page.getByRole("button", { name: "Deny" }).click();

  const recorded = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__approvalDecisions,
  );
  expect(recorded).toEqual([
    { approvalId: "apr-1", nonce: "nonce-xyz-123", decision: "allow_once" },
    { approvalId: "apr-deny", nonce: "nonce-deny-999", decision: "deny" },
  ]);
});

test("supports file attach, preflight warnings, context inspector, and inline artifacts with split pane", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const files: unknown[] = [];
    const artifact = {
      artifactId: "art-1",
      versionId: "v1",
      title: "Q4 Strategy Brief.docx",
      format: "docx",
      sizeBytes: 18_432,
      status: "ready",
      verification: "passed",
      createdAt: "2026-11-26T12:00:00.000Z",
      previewDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    };
    const conv = {
      id: "conv-art",
      title: "Strategy brief",
      pinned: false,
      updatedAt: "2026-11-26T12:00:00.000Z",
      messages: [
        { role: "user", content: "Create a brief" },
        { role: "assistant", content: "Your document is ready." },
      ],
      runs: [
        {
          runId: "run-art",
          attemptId: "att-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [artifact],
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        files: {
          list: async () => files,
          delete: async () => ({}),
          import: async () => {
            const added = {
              fileId: "file-1",
              conversationId: "conv-art",
              displayName: "budget.csv",
              mediaType: "text/csv",
              destination: "chat_only",
              extractionStatus: "extracted",
              extractionSummary: "24 rows",
              sizeBytes: 2048,
              status: "ready",
              createdAt: "2026-11-26T12:00:00.000Z",
              updatedAt: "2026-11-26T12:00:00.000Z",
            };
            files.push(added);
            return {
              status: "imported",
              file: added,
              conversationId: added.conversationId,
            };
          },
          importDropped: async () => ({ status: "imported" }),
        },
        artifact: {
          list: async () => [artifact],
          open: async () => ({ status: "opened" }),
          save: async () => ({ status: "saved" }),
        },
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
          delete: async () => [],
          setPinned: async () => conv,
          preflight: async () => ({
            activeFiles: ["budget.csv"],
            activeMemoriesCount: 3,
            estimatedTokens: 1450,
            routeDisplayName: "Claude Sonnet 4.5",
            supportsVision: true,
            warnings: [
              "This model does not support direct PDF images; extracted text will be used.",
            ],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "Attach file" }).click();
  await expect(page.getByText("budget.csv", { exact: true })).toBeVisible();
  await expect(
    page.getByText(/This model does not support direct PDF images/i),
  ).toBeVisible();

  await page.getByTestId("composer-tools-btn").click();
  await page.getByRole("button", { name: "What Teyrin will see" }).click();
  const inspector = page.getByRole("region", { name: "What Teyrin will see" });
  await expect(inspector).toContainText("1450");
  await expect(inspector).toContainText("Claude Sonnet 4.5");

  // Open conversation with inline artifact & open split-pane preview
  await page
    .getByRole("button", { name: "Strategy brief", exact: true })
    .click();
  await expect(page.getByText("Q4 Strategy Brief.docx")).toBeVisible();
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(
    page.getByRole("complementary", { name: "Q4 Strategy Brief.docx" }),
  ).toBeVisible();
});

test("manages Projects, Continue where I left off, and Project Decisions Log", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let projects = [
      {
        id: "proj-1",
        name: "Teyrin Launch",
        revision: 1,
        selected: true,
        status: "active",
        updatedAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    let decisions = [
      {
        id: "dec-1",
        projectId: "proj-1",
        title: "Use SQLite locally",
        decision: "Keep all history encrypted in local SQLite.",
        rationale: "Zero cloud dependency.",
        status: "active",
        createdAt: "2026-11-26T10:00:00.000Z",
        updatedAt: "2026-11-26T10:00:00.000Z",
      },
    ];
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        project: {
          getCatalogue: async () => ({
            projects,
            revision: 1,
            selectedProjectId: "proj-1",
          }),
          onChanged: () => () => undefined,
          create: async (input: { name: string; parentProjectId?: string }) => {
            projects = [
              ...projects,
              {
                id: "proj-2",
                name: input.name,
                ...(input.parentProjectId
                  ? { parentProjectId: input.parentProjectId }
                  : {}),
                revision: 2,
                selected: false,
                status: "active",
                updatedAt: "2026-11-26T12:00:00.000Z",
              },
            ];
            return {};
          },
          select: async () => ({}),
          selectRoot: async () => ({}),
          rename: async () => ({}),
          archive: async () => ({}),
          restore: async () => ({}),
        },
        decisions: {
          list: async () => decisions,
          save: async (input: {
            id?: string;
            title: string;
            decision: string;
            rationale: string;
            status?: string;
          }) => {
            const record = {
              id: input.id ?? `dec-${decisions.length + 1}`,
              projectId: "proj-1",
              title: input.title,
              decision: input.decision,
              rationale: input.rationale,
              status: input.status ?? "active",
              createdAt: "2026-11-26T12:00:00.000Z",
              updatedAt: "2026-11-26T12:00:00.000Z",
            };
            decisions = input.id
              ? decisions.map((d) => (d.id === input.id ? record : d))
              : [...decisions, record];
            return record;
          },
          delete: async (id: string) => {
            decisions = decisions.filter((d) => d.id !== id);
            return true;
          },
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();

  await page.locator(".project-card__open").first().click();
  await expect(page.getByText("Use SQLite locally")).toBeVisible();

  await page
    .getByRole("button", { name: /^More actions for/u })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Record a decision" }).click();
  await page.getByLabel("Decision title").fill("Ship dark and light themes");
  await page
    .getByLabel("Decision summary")
    .fill("Support both themes via tokens.");
  await page.getByRole("button", { name: "Save decision" }).click();
  await expect(page.getByText("Ship dark and light themes")).toBeVisible();

  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();
  await page.getByRole("button", { name: "New project" }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByLabel("New project name").fill("FieldRadar");
  await dialog.getByText("Put it inside another project").click();
  await dialog.getByLabel("Parent project").selectOption("proj-1");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("FieldRadar").first()).toBeVisible();
});

test("runs Automations immediately and displays expandable plain-English Run Logs", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const schedules = [
      {
        scheduleId: "sched-1",
        name: "Daily morning brief",
        prompt: "Summarise unread items.",
        status: "active",
        revision: 1,
        cadence: { kind: "daily", localTime: "08:30" },
        nextRunAt: "2026-11-27T08:30:00.000Z",
        timeZone: "Europe/London",
        taskCapability: "analyse",
        budget: {
          maxCostUsdCentsPerRun: 25,
          maxDurationMs: 300_000,
          maxRunsPerDay: 1,
        },
        history: [],
      },
    ];
    let ran = false;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        schedule: {
          list: async () => schedules,
          runNow: async () => {
            ran = true;
            return { ok: true };
          },
          runLogs: async () =>
            ran
              ? [
                  {
                    runId: "log-1",
                    scheduleId: "sched-1",
                    scheduleName: "Daily morning brief",
                    status: "completed",
                    attemptCount: 1,
                    costUsdCents: 3,
                    durationMs: 4200,
                    occurrenceAt: "2026-11-26T12:00:00.000Z",
                    startedAt: "2026-11-26T12:00:00.000Z",
                    plainEnglishSummary:
                      "Daily morning brief completed in 4.2s. Reviewed 4 notes and prepared your 3-bullet morning brief.",
                    outputSummary:
                      "Reviewed 4 notes and prepared your 3-bullet morning brief.",
                  },
                ]
              : [],
          pause: async () => schedules[0],
          resume: async () => schedules[0],
          delete: async () => schedules[0],
          create: async () => schedules[0],
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  const row = page
    .getByRole("list", { name: "Your automations" })
    .locator(":scope > li");
  await expect(row).toContainText("Daily morning brief");
  await expect(row).toContainText("Every day at 08:30");
  const more = row.getByRole("button", {
    name: "More actions for Daily morning brief",
  });
  await more.click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const form = page.getByRole("dialog", { name: "Edit Daily morning brief" });
  await expect(form.getByText(/\$0\.25 a time/u)).toBeVisible();
  await expect(form.getByText(/US\$/u)).toHaveCount(0);
  await form.getByRole("button", { name: "Cancel" }).click();
  await more.click();
  await page.getByRole("menuitem", { name: "Run now" }).click();
  await expect(
    page.getByText(
      "Reviewed 4 notes and prepared your 3-bullet morning brief.",
    ),
  ).toBeVisible();
});

test("provides consolidated Settings with Anthropic/Gemini, Confidential opt-out, Monthly Alert, MCP stderr, and Ctrl+K palette", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let confidentialAllowed = true;
    let monthlyAlertCents: number | null = 2500;
    let standing: {
      readonly id: string;
      readonly resource: string;
      readonly toolName: string;
    }[] = [];
    let sessionRules = [
      {
        id: "rule-1",
        kind: "tool",
        toolName: "code.run",
        createdAt: "2026-11-26T12:00:00.000Z",
      },
    ];

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        provider: {
          getState: async () => ({
            configured: true,
            endpoint: "https://api.anthropic.com/v1/messages",
            model: "claude-sonnet-4-5",
            provider: "Anthropic",
            researchConfigured: false,
            profiles: [
              {
                id: "anthropic",
                provider: "Anthropic",
                configured: true,
                endpoint: "https://api.anthropic.com/v1/messages",
                local: false,
                model: "claude-sonnet-4-5",
                models: ["claude-sonnet-4-5", "claude-opus-4-1"],
                requiresCredential: true,
                guidance: {
                  capabilities: ["chat"],
                  description: "Direct Claude API",
                  recommendedFor: "Coding and writing",
                },
              },
              {
                id: "google",
                provider: "Google Gemini",
                configured: true,
                endpoint: "https://generativelanguage.googleapis.com",
                local: false,
                model: "gemini-2.5-pro",
                models: ["gemini-2.5-pro", "gemini-2.5-flash"],
                requiresCredential: true,
                guidance: {
                  capabilities: ["chat"],
                  description: "Direct Gemini API",
                  recommendedFor: "Long-context reasoning",
                },
              },
            ],
          }),
        },
        models: {
          confidentialAccess: {
            get: async () => ({
              allowedProviders: confidentialAllowed ? ["anthropic"] : [],
              providers: [
                {
                  id: "anthropic",
                  provider: "Anthropic",
                  configured: true,
                  allowed: confidentialAllowed,
                },
              ],
            }),
            set: async (input: { allowed: boolean }) => {
              confidentialAllowed = input.allowed;
              return {
                allowedProviders: confidentialAllowed ? ["anthropic"] : [],
                providers: [
                  {
                    id: "anthropic",
                    provider: "Anthropic",
                    configured: true,
                    allowed: confidentialAllowed,
                  },
                ],
              };
            },
          },
        },
        usage: {
          summary: async () => ({
            today: { costUsd: 0.42, requests: 6, unpricedRequests: 0 },
            week: [
              {
                day: "2026-11-26",
                costUsd: 0.42,
                requests: 6,
                unpricedRequests: 0,
              },
            ],
            month: { costUsd: 12.5, requests: 90, unpricedRequests: 0 },
          }),
          getMonthlyAlert: async () => ({
            thresholdUsdCents: monthlyAlertCents,
          }),
          setMonthlyAlert: async (cents: number | null) => {
            monthlyAlertCents = cents;
            return { thresholdUsdCents: monthlyAlertCents };
          },
        },
        approvals: {
          standing: async (
            input:
              | { readonly action: "list" }
              | {
                  readonly action: "add";
                  readonly resource: string;
                  readonly toolName: string;
                }
              | { readonly action: "revoke"; readonly id: string },
          ) => {
            if (input.action === "add") {
              standing.push({
                id: "fixture-permission",
                resource: input.resource,
                toolName: input.toolName,
              });
            } else if (input.action === "revoke") {
              standing = standing.filter(
                (permission) => permission.id !== input.id,
              );
            }
            return [...standing];
          },
          list: async () => [],
          onChanged: () => () => undefined,
          sessionRules: async () => sessionRules,
          clearSessionRules: async () => {
            sessionRules = [];
            return sessionRules;
          },
        },
        mcp: {
          list: async () => [
            {
              id: "mcp-1",
              name: "Local Files",
              status: "error",
              enabled: true,
              transport: "stdio",
              target: "npx server-fs",
              envNames: [],
              headerNames: [],
              tools: [],
              error: "stderr: ENOENT config file missing",
            },
          ],
        },
        chat: {
          listConversations: async () => [
            {
              id: "conv-palette",
              title: "Quarterly Board Deck",
              pinned: false,
              updatedAt: "2026-11-26T12:00:00.000Z",
              messages: [{ role: "user", content: "Prepare board deck" }],
              runs: [],
            },
          ],
          getConversation: async () => ({
            id: "conv-palette",
            title: "Quarterly Board Deck",
            pinned: false,
            updatedAt: "2026-11-26T12:00:00.000Z",
            messages: [{ role: "user", content: "Prepare board deck" }],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
        },
      },
    });
  });

  await page.goto("/");

  // Verify Anthropic and Gemini show up in composer model selector
  const modelSelect = page.getByLabel("Model route");
  const allModels = await openModelSearch(modelSelect);
  await expect(allModels).toContainText("claude-sonnet-4-5");
  await expect(allModels).toContainText("gemini-2.5-pro");
  await page.keyboard.press("Escape");

  // Open Settings -> Models & Keys
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByTestId("model-providers")).toContainText(
    "They never appear on this page or reach an AI model.",
  );
  await expect(page.getByRole("textbox", { name: /api key/i })).toHaveCount(0);

  // Providers start enabled for confidential data and can be opted out.
  await page
    .getByRole("group", { name: "Models & Keys sections" })
    .getByRole("button", { name: "Which model does what" })
    .click();
  const mayRead = page.getByRole("switch", {
    name: "Let Anthropic see private files and notes",
  });
  await expect(mayRead).toBeChecked();
  await mayRead.click();
  await expect(mayRead).not.toBeChecked();

  // Plugins (MCP) stderr diagnostics
  await page.getByRole("tab", { name: "Connections" }).click();
  await page.getByText("For developers", { exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "stderr: ENOENT config file missing",
  );

  // Safety & Spending: Monthly Alert + Session Rules
  await page.getByRole("tab", { name: "Safety & Spending" }).click();
  await page.getByText("Always allow one action in one place").click();
  await page.getByLabel("Website", { exact: true }).fill("https://example.com");
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const allowed = page.getByRole("list", { name: "Allowed in one place" });
  await expect(allowed).toContainText("https://example.com");
  await allowed.getByRole("button", { name: /example\.com/u }).click();
  await expect(page.getByText("Teyrin will ask again.")).toBeVisible();
  await expect(page.getByText(/\$12\.50/u).first()).toBeVisible();
  await page.getByLabel("Monthly warning in dollars").fill("40");
  await page.getByRole("button", { name: "Save", exact: true }).last().click();
  await expect(
    page.getByText("Teyrin will warn you at $40.00 a month."),
  ).toBeVisible();
  const forNow = page.getByRole("list", { name: "Allowed for now" });
  await expect(forNow).toBeVisible();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(forNow).toHaveCount(0);

  // Ctrl+K fuzzy Command Palette
  await page.keyboard.press("Control+k");
  const paletteInput = page.getByLabel(
    "Search commands, chats, projects, and models",
  );
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("qbd");
  await expect(
    page.getByRole("option", { name: /Quarterly Board Deck/i }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Quarterly Board Deck" }),
  ).toBeVisible();
});

test("displays detected Subscription CLIs in Settings -> Models & Keys and chat model picker", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let recheckCount = 0;
    let preset: "balanced" | "maximum_quality" = "balanced";
    let clis = [
      {
        id: "claude-cli",
        command: "claude",
        defaultModel: "claude-cli-default",
        displayName: "Claude (Claude Code CLI)",
        installed: true,
        version: "2.1.332 (Claude Code)",
        installHint: "npm i -g @anthropic-ai/claude-code",
        loginHint:
          "Run `claude` in a terminal to sign in with your Claude account.",
        models: [
          {
            id: "claude-cli-default",
            label: "Claude Default",
            tier: "strong",
            isDefault: true,
          },
          { id: "sonnet", label: "Claude Sonnet", tier: "strong" },
          { id: "opus", label: "Claude Opus", tier: "flagship" },
          { id: "haiku", label: "Claude Haiku", tier: "fast" },
        ],
      },
      {
        id: "codex-cli",
        command: "codex",
        defaultModel: "codex-cli-default",
        displayName: "ChatGPT / Codex (Codex CLI)",
        installed: true,
        version: "codex-cli 0.172.0",
        installHint: "npm i -g @openai/codex",
        loginHint:
          "Run `codex` in a terminal to sign in with your ChatGPT account.",
        models: [
          {
            id: "codex-cli-default",
            label: "Codex Default",
            tier: "strong",
            isDefault: true,
          },
          { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "strong" },
          { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", tier: "flagship" },
          { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tier: "strong" },
          { id: "gpt-6-luna", label: "GPT-6 Luna", tier: "fast" },
          { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", tier: "strong" },
        ],
      },
      {
        id: "antigravity-cli",
        command: "agy",
        defaultModel: "antigravity-cli-default",
        displayName: "Google Antigravity (AI Pro / Ultra CLI)",
        installed: false,
        installHint:
          "irm https://antigravity.google/cli/install.cmd -outfile install.cmd; .\\install.cmd; rm install.cmd",
        loginHint:
          "Run `agy` in a terminal to sign in with your Google AI Pro / Ultra account.",
      },
      {
        id: "gemini-cli",
        command: "gemini",
        defaultModel: "gemini-cli-default",
        displayName: "Google Gemini (Gemini CLI)",
        installed: false,
        installHint: "npm i -g @google/gemini-cli",
        loginHint:
          "Run `gemini` in a terminal to sign in with your Google account.",
      },
    ];
    const buildRouteState = () => ({
      routingPreset: preset,
      kinds: [
        { kind: "quick", label: "Quick questions" },
        { kind: "general", label: "General chat" },
        { kind: "coding", label: "Coding" },
        { kind: "reasoning", label: "Deep reasoning" },
      ],
      models: [
        {
          label: "Claude Sonnet",
          model: "sonnet",
          providerId: "claude-cli",
          tier: "strong",
        },
        {
          label: "GPT-5.6 Sol",
          model: "gpt-5.6-sol",
          providerId: "codex-cli",
          tier: "flagship",
        },
      ],
      table: {},
    });
    (window as unknown as Record<string, unknown>).__cliRechecks = () =>
      recheckCount;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        models: {
          listLocalClis: async (refresh?: boolean) => {
            if (refresh) recheckCount += 1;
            return clis;
          },
          setRoutingPreset: async (value: "balanced" | "maximum_quality") => {
            preset = value;
            return buildRouteState();
          },
          setLocalCliDefaultModel: async (input: {
            model: string | null;
            providerId: string;
          }) => {
            clis = clis.map((cli) =>
              cli.id === input.providerId
                ? {
                    ...cli,
                    configuredDefaultModel: input.model ?? undefined,
                  }
                : cli,
            );
            return clis;
          },
        },
        routes: {
          get: async () => buildRouteState(),
          set: async () => buildRouteState(),
        },
        provider: {
          getState: async () => ({
            configured: true,
            endpoint: "https://claude.ai",
            model: "claude-cli-default",
            provider: "Claude (Subscription CLI)",
            researchConfigured: false,
            profiles: [],
          }),
        },
      },
    });
  });

  await page.goto("/");

  // Detected local CLIs expose their curated per-subscription models in the composer picker.
  const modelSelect = page.getByLabel("Model route");
  await expect(modelSelect).toContainText("Default · Balanced");
  const cliModels = await openModelSearch(modelSelect);
  await expect(cliModels).toContainText("Claude Sonnet");
  await cliModels.getByText("Claude (Subscription)", { exact: true }).click();
  await cliModels
    .getByText("ChatGPT / Codex (Subscription)", { exact: true })
    .click();
  await expect(cliModels).toContainText("Claude Opus");
  await expect(cliModels).toContainText("Claude Haiku");
  await expect(cliModels).toContainText("GPT-6.2 Sol");
  await expect(cliModels).toContainText("GPT-6.2 Astra");
  await expect(cliModels).toContainText("GPT-5.6 Sol");
  await expect(cliModels).not.toContainText("Gemini 2.5 Pro");
  await page.keyboard.press("Escape");

  // Open Settings -> Models & Keys and verify the Subscription CLIs card + Auto mode selector.
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  await expect(
    page.getByRole("heading", {
      name: "Your subscriptions",
    }),
  ).toBeVisible();
  await expect(page.getByText(/it never sees your password/u)).toBeVisible();
  await expect(page.getByText("Claude (Claude Code CLI)")).toBeVisible();
  await expect(page.getByText(/2\.1\.332 \(Claude Code\)/)).toBeVisible();
  await expect(page.getByText("ChatGPT / Codex (Codex CLI)")).toBeVisible();
  await page.getByText("Add another subscription").click();
  await expect(
    page.getByText("Google Antigravity (AI Pro / Ultra CLI)"),
  ).toBeVisible();
  await expect(page.getByText("Google Gemini (Gemini CLI)")).toBeVisible();
  await expect(page.getByText("npm i -g @google/gemini-cli")).toBeVisible();

  // Select a default model for Claude CLI
  const claudeDefaultSelect = page.getByLabel(
    "Claude (Claude Code CLI) model",
    { exact: true },
  );
  await claudeDefaultSelect.selectOption("opus");
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  // The routing choice, on its own page
  const modelsSubnav = page.getByRole("group", {
    name: "Models & Keys sections",
  });
  await modelsSubnav
    .getByRole("button", { name: "Which model does what" })
    .click();
  const autoModeGroup = page.getByTestId("routing-presets");
  await expect(autoModeGroup).toBeVisible();
  const best = autoModeGroup.getByRole("radio", { name: /Best quality/u });
  await best.click();
  await expect(best).toBeChecked();

  await modelsSubnav
    .getByRole("button", { exact: true, name: "Models" })
    .click();
  await page.getByRole("button", { name: "Check again" }).first().click();
  await expect(page.getByText("2 subscriptions ready to use.")).toBeVisible();
  const rechecks = await page.evaluate(() =>
    (window as unknown as { __cliRechecks: () => number }).__cliRechecks(),
  );
  expect(rechecks).toBe(1);
});

test("dismisses slash menu on Escape without mutating input, renders clean web citation chips, past-tense tool steps, and non-duplicated failed run errors", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const webSourceId =
      "web_bf41f58790abcdef1234567890abcdef1234567890abcdef1234567890abcd";
    let callCount = 0;
    const savedWebConv = {
      id: "conv-qa-1",
      title: "Leeds weather",
      pinned: false,
      updatedAt: "2026-11-26T12:00:00.000Z",
      messages: [
        { role: "user", content: "What is the weather in Leeds?" },
        {
          role: "assistant",
          content: `It is 12°C and partly cloudy in Leeds [[cite:${webSourceId}]].`,
        },
      ],
      runs: [
        {
          runId: "run-qa-1",
          attemptId: "att-qa-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          toolSteps: [
            {
              id: "step-web-1",
              name: "web.search",
              label: "Searching public sources…",
              phase: "completed",
              status: "completed",
              durationMs: 310,
              round: 1,
            },
          ],
          citations: [
            {
              classification: "public",
              locator: "https://www.bbc.co.uk/weather/2644688",
              sourceId: webSourceId,
              title: "Leeds – BBC Weather",
            },
          ],
          artifacts: [],
          route: {
            providerId: "claude-cli",
            model: "haiku",
            displayName: "Claude (Subscription)",
            reason: "Auto picked Claude Haiku",
          },
          usage: {
            promptTokens: 50,
            completionTokens: 20,
            costUsd: 0,
            model: "haiku",
            provider: "Claude (Subscription)",
          },
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => (callCount > 0 ? [savedWebConv] : []),
          getConversation: async () => savedWebConv,
          delete: async () => [],
          setPinned: async () => savedWebConv,
          start: async (
            input: { prompt: string },
            onEvent: (ev: unknown) => void,
          ) => {
            callCount += 1;
            const identity = {
              attemptId: `att-qa-${callCount}`,
              conversationId: "conv-qa-1",
              requestId: `req-qa-${callCount}`,
              runId: `run-qa-${callCount}`,
              streamId: `str-qa-${callCount}`,
              taskId: `task-qa-${callCount}`,
            };
            onEvent({ accepted: true, ...identity });

            if (input.prompt.includes("Fail cleanly")) {
              onEvent({
                ...identity,
                chatEvent: {
                  type: "chat.routed",
                  route: {
                    provider: "ChatGPT / Codex (Subscription)",
                    model: "gpt-6.2-sol",
                    profileId: "codex-cli",
                    reason: "Explicit route",
                  },
                },
              });
              onEvent({
                ...identity,
                error:
                  "That model isn't supported by your current subscription plan. Pick another model or switch to Auto.",
              });
              return {
                dispose: () => undefined,
                identity,
                stop: async () => true,
              };
            }

            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.tool_progress",
                toolProgress: {
                  id: "step-web-1",
                  toolName: "web.search",
                  label: "Searching public sources…",
                  phase: "completed",
                  status: "completed",
                  durationMs: 310,
                  round: 1,
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.citation",
                citation: {
                  citation: {
                    classification: "public",
                    locator: "https://www.bbc.co.uk/weather/2644688",
                    sourceId: webSourceId,
                    title: "Leeds – BBC Weather",
                  },
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.delta",
                content: `It is 12°C and partly cloudy in Leeds [[cite:${webSourceId}]].`,
              },
            });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.completed" },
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

  // 1. Slash menu opens on "/", lists all 8 commands, and Escape closes without mutating "/" to "/ ".
  const box = page.getByLabel("Message Teyrin");
  await box.fill("/");
  const slashMenu = page.getByRole("listbox", { name: "Slash commands" });
  await expect(slashMenu).toBeVisible();
  await expect(slashMenu.getByRole("option")).toHaveCount(8);
  await box.press("Escape");
  await expect(slashMenu).toHaveCount(0);
  await expect(box).toHaveValue("/");

  // 2. Web search citation chip renders as clean domain pill ("bbc.co.uk", never raw "web_bf41f587...") after sentence punctuation, and tool step uses past tense.
  await box.fill("What is the weather in Leeds?");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".md-cite-chip")).toHaveText("bbc.co.uk");
  await expect(page.locator(".md-paragraph").first()).toContainText(
    "in Leeds.",
  );
  await expect(page.getByText(/web_bf41/i)).toHaveCount(0);
  await page.locator(".tool-steps-group__summary").click();
  await expect(page.getByText("Searched public sources")).toBeVisible();
  await page.locator(".md-cite-chip").click();
  await expect(
    page.getByRole("complementary", { name: "Sources" }),
  ).toContainText("Leeds – BBC Weather");

  // 3. Failed run shows "Attempted with ..." (not "Answered by ...") and does not duplicate error in footer.
  await box.fill("Fail cleanly");
  await page.getByRole("button", { name: "Send message" }).click();
  const errText =
    "That model isn't supported by your current subscription plan. Pick another model or switch to Auto.";
  await expect(page.getByText(errText)).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Attempted with GPT-6.2 Sol" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Answered by GPT-6.2 Sol" }),
  ).toHaveCount(0);
});

test("renders rebuilt Code screen with file-grouped hunk diff viewer, terminal/processes, git/checkpoints, worktree, export, and toolchains", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const actions: Record<string, unknown[]> = {
      checkout: [],
      commit: [],
      exportApply: [],
      provision: [],
      revertFile: [],
      revertHunk: [],
      saveAuthor: [],
      stopProcess: [],
      terminalWrite: [],
      undo: [],
    };
    (window as unknown as Record<string, unknown>).__codeActions = actions;

    let termListener: ((ev: unknown) => void) | undefined;
    let shellRunning = false;
    let buffer = "Initial sandbox ready.\n";
    let processes = [
      {
        command: "npm run dev",
        id: "proc_12345678",
        label: "Vite dev server",
        network: false,
        startedAt: "2026-11-26T12:00:00.000Z",
        status: "running",
        workspaceId: "ws_111111111111",
      },
    ];
    let diffFiles = [
      {
        additions: 2,
        deletions: 1,
        displayPath: "src/calc.ts",
        headers: [
          "diff --git a/src/calc.ts b/src/calc.ts",
          "--- a/src/calc.ts",
          "+++ b/src/calc.ts",
        ],
        hunks: [
          {
            header: "@@ -1,3 +1,4 @@",
            id: "hunk_0_abcd1234",
            index: 0,
            lines: [
              {
                newLine: 1,
                oldLine: 1,
                raw: " export function add(a: number, b: number) {",
                text: "export function add(a: number, b: number) {",
                type: "context",
              },
              {
                oldLine: 2,
                raw: "-  return a - b;",
                text: "  return a - b;",
                type: "del",
              },
              {
                newLine: 2,
                raw: "+  // Fixed addition",
                text: "  // Fixed addition",
                type: "add",
              },
              {
                newLine: 3,
                raw: "+  return a + b;",
                text: "  return a + b;",
                type: "add",
              },
            ],
            newLines: 4,
            newStart: 1,
            oldLines: 3,
            oldStart: 1,
            rawPatch: "",
          },
        ],
        id: "file_1",
        newPath: "src/calc.ts",
        oldPath: "src/calc.ts",
        status: "modified",
      },
    ];
    const workspace = {
      baseBranch: "teyrin/demo-111111",
      baseCommit: "a".repeat(40),
      checkpoints: [
        {
          actor: { kind: "agent" },
          at: "2026-11-26T12:01:00.000Z",
          commit: "b".repeat(40),
          label: "Fix add in src/calc.ts",
        },
        {
          actor: { kind: "owner" },
          at: "2026-11-26T12:02:00.000Z",
          commit: "c".repeat(40),
          label: "Manual tweak",
        },
      ],
      createdAt: "2026-11-26T12:00:00.000Z",
      id: "ws_111111111111",
      mode: "worktree",
      name: "demo-app",
      source: {
        branch: "teyrin/demo-111111",
        hostRepoPath: "C:\\repos\\demo-app",
        kind: "worktree",
        label: "demo-app",
        worktreePath: "C:\\repos\\demo-app\\.teyrin-worktrees\\ws_111111111111",
      },
    };
    let gitAuthor = {
      email: "owner@example.com",
      name: "Owner Dev",
      source: "host",
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        code: {
          branches: async () => ({
            current: "teyrin/demo-111111",
            local: ["main", "teyrin/demo-111111"],
            remote: ["origin/main"],
          }),
          checkout: async (_id: string, branch: string, create?: boolean) => {
            actions.checkout.push({ branch, create });
            return `Switched to branch ${branch}.`;
          },
          clone: async () => workspace,
          commit: async (_id: string, message: string, branch?: string) => {
            actions.commit.push({ branch, message });
            return "abc1234 Committed";
          },
          diagnostics: async () => ({
            durationMs: 25,
            errors: [
              {
                code: "TS2322",
                file: "src/calc.ts",
                line: 3,
                message: "Type mismatch example",
                severity: "error",
                source: "tsc",
              },
            ],
            runnersUsed: ["tsc"],
            summary: "1 error (tsc).",
            timedOut: false,
            warnings: [],
          }),
          diff: async () => "",
          exportApply: async (id: string) => {
            actions.exportApply.push(id);
            return {
              appliedFiles: 1,
              summary: "Applied 1 file(s) to host worktree.",
              targetPath: workspace.source.worktreePath,
            };
          },
          exportPreview: async () => ({
            cleanApply: true,
            files: [{ path: "src/calc.ts", status: "modified" }],
            patch: "",
            summary: "1 changed file(s) ready to apply.",
            targetPath: workspace.source.worktreePath,
          }),
          fetch: async () => ({
            refs: [],
            remote: "https://github.com/o/r.git",
          }),
          gitAuthor: async () => gitAuthor,
          log: async () => [
            {
              author: "Owner Dev",
              date: "2026-11-26T11:55:00.000Z",
              hash: "d".repeat(40),
              subject: "Initial calculator implementation",
            },
          ],
          onChanged: () => () => undefined,
          onTerminalOutput: (cb: (ev: unknown) => void) => {
            termListener = cb;
            return () => undefined;
          },
          openFolder: async () => workspace,
          openWorktree: async () => workspace,
          parsedDiff: async () => diffFiles,
          processStop: async (procId: string) => {
            actions.stopProcess.push(procId);
            processes = processes.map((p) =>
              p.id === procId ? { ...p, status: "stopped" } : p,
            );
            return processes[0];
          },
          processesList: async () => processes,
          provisionToolchains: async () => {
            actions.provision.push(true);
            return {
              installed: ["rg"],
              ok: true,
              output: "Installed ripgrep.",
              report: {
                checkedAt: "2026-11-26T12:05:00.000Z",
                devcontainer: {
                  image: "mcr.microsoft.com/devcontainers/typescript-node:22",
                  path: ".devcontainer/devcontainer.json",
                },
                missingRecommended: [],
                tools: [
                  {
                    available: true,
                    id: "node",
                    name: "Node.js",
                    version: "v22.12.0",
                  },
                  {
                    available: true,
                    id: "rg",
                    name: "ripgrep",
                    version: "14.1.0",
                  },
                ],
              },
              warnings: [],
            };
          },
          pull: async () => "Already up to date.",
          push: async () => "Pushed.",
          remove: async () => ({ workspaces: [] }),
          revertFile: async (_id: string, filePath: string) => {
            actions.revertFile.push(filePath);
            diffFiles = [];
            return `Reverted ${filePath}.`;
          },
          revertHunk: async (
            _id: string,
            filePath: string,
            hunkIndex: number,
          ) => {
            actions.revertHunk.push({ filePath, hunkIndex });
            return `Reverted hunk ${hunkIndex + 1}.`;
          },
          select: async () => ({
            activeWorkspaceId: workspace.id,
            workspaces: [workspace],
          }),
          setGitAuthor: async (name: string, email: string) => {
            actions.saveAuthor.push({ email, name });
            gitAuthor = { email, name, source: "saved" };
            return gitAuthor;
          },
          state: async () => ({
            activeWorkspaceId: workspace.id,
            workspaces: [workspace],
          }),
          terminalBuffer: async () => ({ buffer, running: shellRunning }),
          terminalClear: async () => {
            buffer = "";
          },
          terminalStart: async () => {
            shellRunning = true;
            return { reused: false, running: true, workspaceId: workspace.id };
          },
          terminalStop: async () => {
            shellRunning = false;
            return true;
          },
          terminalWrite: async (_id: string, data: string) => {
            actions.terminalWrite.push(data);
            buffer += `$ ${data}ok\n`;
            termListener?.({
              at: "2026-11-26T12:06:00.000Z",
              chunk: `$ ${data}ok\n`,
              source: "shell",
              stream: "stdout",
              workspaceId: workspace.id,
            });
          },
          toolchains: async () => ({
            checkedAt: "2026-11-26T12:04:00.000Z",
            devcontainer: {
              image: "mcr.microsoft.com/devcontainers/typescript-node:22",
              path: ".devcontainer/devcontainer.json",
            },
            missingRecommended: ["rg"],
            tools: [
              {
                available: true,
                id: "node",
                name: "Node.js",
                version: "v22.12.0",
              },
              { available: false, id: "rg", name: "ripgrep" },
            ],
          }),
          undo: async (_id: string, commit: string) => {
            actions.undo.push(commit);
            return workspace;
          },
        },
      },
    });
  });

  await page.goto("/");
  await openFolderPage(page, "demo-app");
  await expect(
    page.getByRole("heading", { level: 1, name: "demo-app" }),
  ).toBeVisible();

  // Changes tab: file-grouped hunk diff viewer + Reviewed/Discard section
  await expect(page.getByText("src/calc.ts")).toBeVisible();
  await expect(page.getByText("Modified")).toBeVisible();
  const hunkReviewedBtn = page
    .locator(".code-diff-hunk__actions")
    .getByRole("button", { name: "Reviewed" });
  await hunkReviewedBtn.click();
  await expect(hunkReviewedBtn).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Discard section" }).click();
  await page.getByRole("button", { name: "Discard this section" }).click();

  // Copying the changes back shows what will change first
  await page.getByRole("button", { name: "Copy changes to my folder" }).click();
  await page
    .getByRole("region", { name: "Copy changes to my folder" })
    .getByRole("button", { name: "Copy them" })
    .click();

  // Occasional developer jobs live in the folder's menu
  const more = page.getByRole("button", { name: "More actions for demo-app" });
  await more.click();
  await page
    .getByRole("menuitem", { name: "Show installed developer tools" })
    .click();
  await expect(page.getByText(".devcontainer/devcontainer.json")).toBeVisible();
  await page.getByRole("button", { name: "Install what is missing" }).click();

  await more.click();
  await page.getByRole("menuitem", { name: /^Check the code/u }).click();
  await expect(page.getByText("Type mismatch example")).toBeVisible();

  // Terminal & Background Processes tab
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Start terminal" }).click();
  await page.getByLabel("Terminal command").fill("pwd");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByLabel("Terminal output")).toContainText("$ pwd");
  await expect(page.getByText("Vite dev server")).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();

  // History shows who made each change
  await page.getByRole("tab", { name: "History" }).click();
  await expect(
    page.getByText("Initial calculator implementation"),
  ).toBeVisible();
  await expect(page.locator(".code-actor-pill--agent")).toHaveText("Agent");
  await expect(page.locator(".code-actor-pill--owner")).toHaveText("Owner");
  await page.getByLabel("Commit message").fill("Fix calculator");
  await page.getByRole("button", { name: "Commit", exact: true }).click();
  await page.getByRole("button", { name: "Save author" }).click();
  await page.getByRole("button", { name: "Undo" }).first().click();

  const recorded = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__codeActions,
  );
  expect(recorded).toMatchObject({
    commit: [{ message: "Fix calculator" }],
    exportApply: ["ws_111111111111"],
    provision: [true],
    revertHunk: [{ filePath: "src/calc.ts", hunkIndex: 0 }],
    saveAuthor: [{ email: "owner@example.com", name: "Owner Dev" }],
    stopProcess: ["proc_12345678"],
    terminalWrite: ["pwd\n"],
  });
});

test("provides Settings -> Phone with switches, QR pairing, and device revocation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let enabled = false;
    let keepAwake = false;
    let runInTray = true;
    let startWithWindows = false;
    let devices = [
      {
        deviceId: "dev_pixel8",
        deviceName: "Pixel 8 Pro",
        platform: "android" as const,
        pairedAt: new Date(Date.now() - 3600_000).toISOString(),
        lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
        revoked: false,
      },
    ];
    const snapshot = () => ({
      enabled,
      running: enabled,
      port: 17421,
      tailscaleDnsName: "teyrin-host.example.ts.net",
      tailscaleServeActive: true,
      serverUrl: "https://teyrin-host.example.ts.net",
      keepAwake,
      runInTray,
      link: "unavailable",
      startWithWindows,
      connectedClients: 0,
      devices,
    });

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        companion: {
          getStatus: async () => snapshot(),
          setConfig: async (cfg: {
            enabled?: boolean;
            keepAwake?: boolean;
            runInTray?: boolean;
            startWithWindows?: boolean;
          }) => {
            if (typeof cfg.enabled === "boolean") enabled = cfg.enabled;
            if (typeof cfg.keepAwake === "boolean") keepAwake = cfg.keepAwake;
            if (typeof cfg.runInTray === "boolean") runInTray = cfg.runInTray;
            if (typeof cfg.startWithWindows === "boolean") {
              startWithWindows = cfg.startWithWindows;
            }
            return snapshot();
          },
          createPairing: async (purpose?: "link") => ({
            expiresAt: new Date(
              Date.now() + (purpose === "link" ? 600_000 : 120_000),
            ).toISOString(),
            qrPath: "M4,4h1v1h-1zM5,4h1v1h-1z",
            qrViewBoxSize: 29,
            serverUrl: "https://teyrin-host.example.ts.net",
            uri: `teyrin-pair://v1?v=1&for=${purpose ?? "scan"}`,
          }),
          revokeDevice: async (id: string) => {
            devices = devices.map((d) =>
              d.deviceId === id ? { ...d, revoked: true } : d,
            );
            return snapshot();
          },
          configureTailscale: async () => ({
            ok: true,
            serverUrl: "https://teyrin-host.example.ts.net",
            message: "Tailscale HTTPS is active.",
            serveCommand:
              "tailscale serve --bg --https=443 http://127.0.0.1:17421",
            status: snapshot(),
          }),
          onSync: () => () => undefined,
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Phone" }).click();

  // A phone is already paired, so it comes first and the steps are folded.
  const paired = page.getByRole("list", { name: "Paired phones" });
  await expect(paired).toContainText("Pixel 8 Pro");
  const access = page.getByRole("switch", { name: "Phone access" }).first();
  await access.click();
  await expect(access).toBeChecked();
  const awake = page.getByRole("switch", { name: "Stay awake" });
  await awake.click();
  await expect(awake).toBeChecked();
  await expect(
    page.getByRole("switch", { name: "Carry on when I close the window" }),
  ).toBeChecked();
  const atStart = page.getByRole("switch", { name: "Start with my computer" });
  await atStart.click();
  await expect(atStart).toBeChecked();

  const steps = page.getByRole("list", { name: "Phone setup steps" });
  if (!(await steps.isVisible())) {
    await page.getByText(/^(Set up another phone|Finish setting up)$/u).click();
  }
  await steps.getByRole("button", { name: /^Pair your phone/u }).click();
  await page.getByRole("button", { name: "Show the code" }).click();
  await expect(
    page.getByRole("img", { name: "Teyrin mobile pairing QR code" }),
  ).toBeVisible();
  // Without a camera: a longer-lasting link, and an answer beside the button.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset["copied"] = text;
        },
      },
    });
  });
  const card = page.locator(".companion-qr-card");
  await expect(card).toContainText(/Expires in [12]:/u);
  await card.getByRole("button", { name: "Copy pairing link" }).click();
  await expect(card).toContainText("Copied. Send it to your phone");
  await expect(card).toContainText(/Expires in (?:9|10):/u);
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    "teyrin-pair://v1?v=1&for=link",
  );

  await paired.getByRole("button", { name: "Remove Pixel 8 Pro" }).click();
  await expect(
    page.getByText("That phone can no longer get in."),
  ).toBeVisible();
  await expect(paired).toHaveCount(0);
});

test("Settings -> Phone connects from anywhere, with Tailscale as the other way", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let link: "connecting" | "online" | "stopped" = "stopped";
    let asked = 0;
    const snapshot = () => ({
      connectedClients: 0,
      devices: [],
      enabled: true,
      keepAwake: false,
      link,
      port: 17421,
      runInTray: true,
      running: true,
      serverUrl: null,
      startWithWindows: false,
      tailscaleDnsName: null,
      tailscaleServeActive: false,
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        companion: {
          getStatus: async () => {
            asked += 1;
            if (link === "connecting" && asked > 1) link = "online";
            return snapshot();
          },
          onSync: () => () => undefined,
          setConfig: async (config: { linkEnabled?: boolean }) => {
            asked = 1;
            link = config.linkEnabled ? "connecting" : "stopped";
            return snapshot();
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Phone" }).click();
  const steps = page.getByRole("list", { name: "Phone setup steps" });
  await steps.getByRole("button", { name: /^Put the app on/u }).click();
  await expect(steps).toContainText("an app for iPhone and Android");
  await expect(steps).not.toContainText("install-android");
  await steps.getByRole("button", { name: /^Connect them privately/u }).click();
  await expect(steps).toContainText("Teyrin can't read it");
  await expect(
    page.getByRole("button", { name: "Connect with Tailscale" }),
  ).toBeHidden();
  await page.getByText("Use Tailscale instead").click();
  await expect(
    page.getByRole("button", { name: "Connect with Tailscale" }),
  ).toBeVisible();

  await steps.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(steps).toContainText("Connecting…");
  await steps.getByRole("button", { name: /^Connect them privately/u }).click();
  await expect(steps).toContainText("Your phone can reach this computer");
  await steps.getByRole("button", { name: "Turn off" }).click();
  await expect(steps).toContainText("free and without an account");
});

test("composer Send button stays inside toolbar bounds on long model slugs", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        provider: {
          getState: async () => ({
            configured: true,
            endpoint: "https://api.allmodels.io/oai/chat/completions",
            model: "deepseek/deepseek-v4.1-flash-abliterated",
            provider: "AllModels",
            researchConfigured: false,
            profiles: [
              {
                id: "allmodels",
                provider: "AllModels",
                configured: true,
                endpoint: "https://api.allmodels.io/oai/chat/completions",
                local: false,
                model: "deepseek/deepseek-v4.1-flash-abliterated",
                models: ["deepseek/deepseek-v4.1-flash-abliterated"],
                requiresCredential: true,
                guidance: {
                  capabilities: ["chat"],
                  description: "AllModels open-weight endpoint",
                  recommendedFor: "Reasoning and coding",
                },
              },
            ],
          }),
        },
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const modelSelect = page.getByLabel("Model route");
  await expect(modelSelect).toBeVisible();
  await openModelSearch(modelSelect);
  await page
    .getByLabel("Search models")
    .fill("deepseek-v4.1-flash-abliterated");
  await page
    .getByRole("option", { name: /deepseek-v4\.1-flash-abliterated/u })
    .first()
    .click();
  await expect(modelSelect).toHaveAttribute(
    "title",
    "AllModels · deepseek/deepseek-v4.1-flash-abliterated",
  );

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 700 },
  ]) {
    await page.setViewportSize(viewport);
    const bounds = await page.evaluate(() => {
      const box = document
        .querySelector(".composer-box")
        ?.getBoundingClientRect();
      const sendBtn = document
        .querySelector(".composer-toolbar__right button")
        ?.getBoundingClientRect();
      const leftRow = document
        .querySelector(".composer-toolbar__left")
        ?.getBoundingClientRect();
      if (!box || !sendBtn || !leftRow) return null;
      return {
        boxLeft: box.left,
        boxRight: box.right,
        boxBottom: box.bottom,
        sendLeft: sendBtn.left,
        sendRight: sendBtn.right,
        sendBottom: sendBtn.bottom,
        leftRight: leftRow.right,
      };
    });
    expect(bounds).not.toBeNull();
    expect(bounds!.sendRight).toBeLessThanOrEqual(bounds!.boxRight - 1);
    expect(bounds!.sendLeft).toBeGreaterThanOrEqual(bounds!.leftRight - 1);
    expect(bounds!.sendLeft).toBeGreaterThanOrEqual(bounds!.boxLeft);
    expect(bounds!.sendBottom).toBeLessThanOrEqual(bounds!.boxBottom);
  }
});

/** Opens the model picker and returns its list. */
async function openModelSearch(modelSelect: Locator): Promise<Locator> {
  await modelSelect.click();
  const list = modelSelect.page().getByRole("listbox", { name: "Models" });
  await expect(list).toBeVisible();
  return list;
}
