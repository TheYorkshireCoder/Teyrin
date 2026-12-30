import { expect, test } from "@playwright/test";

import { openFolderPage } from "./go-to.js";

test("CodeView Ask bar, GitHub freshness pill + Pull latest, nested repo banner, and 1-click jump to Chat with SplitPane", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let pulled = false;
    const remoteChecks: Array<{ workspaceId: string; refresh?: boolean }> = [];
    const pullCalls: string[] = [];
    const startCalls: Array<{ conversationId?: string; prompt: string }> = [];
    (window as unknown as Record<string, unknown>).__codeUxProbe = {
      remoteChecks,
      pullCalls,
      startCalls,
    };

    const ws = {
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_ux_1",
      mode: "sandbox",
      name: "lens-pilot",
      nestedGitRepos: ["apps/web", "services/api"],
      source: {
        hostPath: "D:\\lens-pilot",
        kind: "folder",
        label: "lens-pilot",
      },
    };

    const oldConv = {
      id: "conv-existing-1",
      title: "Older chat",
      pinned: false,
      updatedAt: "2026-11-27T08:00:00.000Z",
      messages: [{ id: "u-old", role: "user", content: "Old question" }],
      runs: [],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [oldConv],
          getConversation: async () => oldConv,
          delete: async () => [],
          setPinned: async () => oldConv,
          start: async (
            input: { conversationId?: string; prompt: string },
            onEvent: (ev: unknown) => void,
          ) => {
            startCalls.push(input);
            const identity = {
              attemptId: "att-ask-1",
              conversationId: "conv-ask-new-1",
              requestId: "req-ask-1",
              runId: "run-ask-1",
              streamId: "str-ask-1",
              taskId: "task-ask-1",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.delta",
                content: "Reviewing lens-pilot architecture now.",
              },
            });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
        code: {
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [],
          branches: async () => ({
            current: "main",
            local: ["main"],
            remote: ["origin/main"],
          }),
          log: async () => [],
          processesList: async () => [],
          terminalBuffer: async () => ({ buffer: "", running: false }),
          remoteStatus: async (workspaceId: string, refresh?: boolean) => {
            remoteChecks.push({ workspaceId, refresh });
            if (pulled) {
              return {
                checkedAt: "2026-11-27T08:05:00.000Z",
                currentBranch: "main",
                defaultBranch: "main",
                remoteUrl: "https://github.com/owner/lens-pilot.git",
                status: "up_to_date",
                summary: "Up to date with origin/main",
              };
            }
            return {
              behindCount: 3,
              checkedAt: "2026-11-27T08:00:00.000Z",
              currentBranch: "main",
              defaultBranch: "main",
              remoteUrl: "https://github.com/owner/lens-pilot.git",
              status: "behind",
              summary: "Behind origin/main by 3 commits",
            };
          },
          pull: async (workspaceId: string) => {
            pullCalls.push(workspaceId);
            pulled = true;
            return "Pulled 3 commits from origin/main.";
          },
        },
      },
    });
  });

  await page.goto("/");
  // Open an existing chat first so we prove Ask from Code starts a brand-new conversation
  await page.getByRole("button", { name: "Older chat", exact: true }).click();
  await expect(page.getByText("Old question")).toBeVisible();

  await openFolderPage(page, "lens-pilot");

  // Nested Git repos banner
  await expect(
    page.getByText(
      /This folder contains Git repositories inside subfolders \(e\.g\. apps\/web, services\/api\)/u,
    ),
  ).toBeVisible();

  // Behind GitHub pill + 1-click Pull latest
  await expect(page.getByText("Behind origin/main by 3")).toBeVisible();
  await page.getByRole("button", { name: "Pull latest" }).click();
  await expect(page.getByText("Up to date with GitHub")).toBeVisible();

  // On-demand remote status refresh button
  await page.getByRole("button", { name: "Refresh remote status" }).click();

  // Ask Teyrin about <active.name> bar + 4 starter chips
  await expect(page.getByLabel("Ask Teyrin about lens-pilot")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Review my changes" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Look for bugs" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Run tests and fix errors" }),
  ).toBeVisible();

  // Asking for an explanation jumps straight to Chat, opens SplitPane, and sends prompt in a new conversation
  await page.getByRole("button", { name: "Explain this folder" }).click();

  await expect(
    page.getByText("Reviewing lens-pilot architecture now."),
  ).toBeVisible();
  await expect(
    page.getByRole("complementary", { name: /Changes · lens-pilot/ }),
  ).toBeVisible();

  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          __codeUxProbe: {
            pullCalls: string[];
            remoteChecks: Array<{ workspaceId: string; refresh?: boolean }>;
            startCalls: Array<{ conversationId?: string; prompt: string }>;
          };
        }
      ).__codeUxProbe,
  );
  expect(probe.pullCalls).toEqual(["ws_ux_1"]);
  expect(
    probe.remoteChecks.some(
      (entry) => entry.workspaceId === "ws_ux_1" && entry.refresh === true,
    ),
  ).toBe(true);
  expect(probe.startCalls).toHaveLength(1);
  expect(probe.startCalls[0]?.conversationId).toBeUndefined();
  expect(probe.startCalls[0]?.prompt).toContain("lens-pilot");
  // Reviews stay read-only; typed tasks and "Run tests and fix errors" use Build.
  expect(
    (probe.startCalls[0] as { chatMode?: string } | undefined)?.chatMode,
  ).toBe("ask");
});

test("Chat active repo context bar, coding starters, and SplitPane auto-open respecting manual close", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const changeListeners: Array<(ev: { workspaceId: string }) => void> = [];
    (window as unknown as Record<string, unknown>).__emitCodeChanged = (
      workspaceId: string,
    ) => {
      for (const listener of changeListeners) {
        listener({ workspaceId });
      }
    };

    const ws = {
      baseBranch: "feat/seamless",
      baseCommit: "b".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_chat_bar_1",
      projectId: "project_code_fixture",
      mode: "worktree",
      name: "teyrin-app",
      source: {
        branch: "feat/seamless",
        hostRepoPath: "D:\\teyrin-app",
        kind: "worktree",
        label: "teyrin-app",
        worktreePath: "D:\\teyrin-app-wt",
      },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "project_code_fixture",
                name: "Code fixture",
                status: "active",
              },
            ],
            revision: 1,
            selectedProjectId: "project_code_fixture",
          }),
        },
        chat: {
          listConversations: async () => [],
          getConversation: async () => ({
            id: "conv-stream-1",
            title: "Stream check",
            pinned: false,
            updatedAt: "2026-11-27T08:00:00.000Z",
            messages: [],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            const identity = {
              attemptId: "att-s-1",
              conversationId: "conv-stream-1",
              requestId: "req-s-1",
              runId: "run-stream-1",
              streamId: "str-s-1",
              taskId: "task-s-1",
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: { type: "chat.delta", content: "Editing files now…" },
            });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
        code: {
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          openFolder: async (projectId: string | null) => {
            (
              window as unknown as Record<string, unknown>
            ).__pickedCodeFolderFor = projectId;
            return ws;
          },
          onChanged: (cb: (ev: { workspaceId: string }) => void) => {
            changeListeners.push(cb);
            return () => undefined;
          },
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [],
          branches: async () => ({
            current: "feat/seamless",
            local: ["main", "feat/seamless"],
            remote: ["origin/main"],
          }),
          log: async () => [],
          processesList: async () => [],
          terminalBuffer: async () => ({ buffer: "", running: false }),
          remoteStatus: async () => ({
            checkedAt: "2026-11-27T08:00:00.000Z",
            currentBranch: "feat/seamless",
            defaultBehindCount: 2,
            defaultBranch: "main",
            remoteUrl: "https://github.com/owner/teyrin-app.git",
            status: "local_only",
            summary: "Local branch; main is behind origin/main by 2 commits",
          }),
        },
      },
    });
  });

  await page.goto("/");

  // Active Repo Context Bar in Chat
  const folder = page.getByLabel("Active folder");
  await expect(folder).toBeVisible();
  await expect(folder).toContainText("teyrin-app");
  await expect(folder).toContainText("feat/seamless");
  await expect(folder).toContainText("main behind by 2");

  // Tailored coding starter chips instead of generic personal-assistant starters
  await expect(
    page.getByRole("button", { name: "Review teyrin-app" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Look for bugs" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Run the tests and fix what fails" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Explain how it works" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Help me plan this week's priorities" }),
  ).toHaveCount(0);

  // Choosing a folder from Chat stays in the same chat.
  await page.getByTestId("composer-anchor-folder").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as Record<string, unknown>).__pickedCodeFolderFor,
      ),
    )
    .toBe("project_code_fixture");
  await expect(page.getByLabel("Message Teyrin")).toBeVisible();

  // Start an active chat stream
  await page.getByLabel("Message Teyrin").fill("Fix the login bug");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Editing files now…")).toBeVisible();

  // code.onChanged during active stream auto-opens Code SplitPane
  await page.evaluate(() =>
    (
      window as unknown as { __emitCodeChanged: (id: string) => void }
    ).__emitCodeChanged("ws_chat_bar_1"),
  );
  const pane = page.getByRole("complementary", {
    name: /Changes · teyrin-app/,
  });
  await expect(pane).toBeVisible();

  // Manual close is respected for subsequent code.onChanged events in the same turn
  await page.getByRole("button", { name: "Close side panel" }).click();
  await expect(pane).toHaveCount(0);
  await page.evaluate(() =>
    (
      window as unknown as { __emitCodeChanged: (id: string) => void }
    ).__emitCodeChanged("ws_chat_bar_1"),
  );
  await expect(pane).toHaveCount(0);
});

test("SplitPane sticky Apply/Commit/Push/Open footer, turn diff summary chip, and collapsed tool step target previews", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const actions: Array<{ type: string; value?: string }> = [];
    (window as unknown as Record<string, unknown>).__landingProbe = { actions };

    const ws = {
      baseBranch: "main",
      baseCommit: "c".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_land_1",
      projectId: "project_code_fixture",
      mode: "sandbox",
      name: "core-lib",
      source: { hostPath: "D:\\core-lib", kind: "folder", label: "core-lib" },
    };

    const conv = {
      id: "conv-tools-1",
      title: "Refactor memory",
      pinned: false,
      updatedAt: "2026-11-27T08:00:00.000Z",
      messages: [
        { id: "u-t1", role: "user", content: "Update memory and run tests" },
        {
          id: "a-t1",
          role: "assistant",
          content: "Updated `src/memory.ts` and `src/index.ts`; tests pass.",
          runId: "run-t1",
        },
      ],
      runs: [
        {
          runId: "run-t1",
          attemptId: "att-t1",
          assistantMessageId: "a-t1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [],
          toolSteps: [
            {
              id: "step-1",
              name: "code.read",
              label: "Reading code…",
              phase: "completed",
              status: "completed",
              round: 1,
              argsPreview: '{"path":"package.json"}',
              durationMs: 12,
            },
            {
              id: "step-2",
              name: "code.replace",
              label: "Replacing code…",
              phase: "completed",
              status: "completed",
              round: 1,
              argsPreview: '{"path":"src/memory.ts","old":"foo","new":"bar"}',
              durationMs: 24,
            },
            {
              id: "step-3",
              name: "code.edit",
              label: "Editing code…",
              phase: "completed",
              status: "completed",
              round: 1,
              argsPreview: '{"path":"src/index.ts"}',
              durationMs: 18,
            },
            {
              id: "step-4",
              name: "code.run",
              label: "Running a command…",
              phase: "completed",
              status: "completed",
              round: 2,
              argsPreview: '{"command":"pnpm test"}',
              durationMs: 910,
            },
            {
              id: "step-5",
              name: "git.remote_status",
              label: "Checking remote status…",
              phase: "completed",
              status: "completed",
              round: 2,
              durationMs: 140,
            },
          ],
        },
      ],
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "project_code_fixture",
                name: "Code fixture",
                status: "active",
              },
            ],
            revision: 1,
            selectedProjectId: "project_code_fixture",
          }),
        },
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
          delete: async () => [],
          setPinned: async () => conv,
        },
        code: {
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [
            {
              additions: 4,
              deletions: 1,
              displayPath: "src/memory.ts",
              headers: [],
              hunks: [
                {
                  header: "@@ -1,2 +1,5 @@",
                  id: "h-0",
                  index: 0,
                  lines: [
                    {
                      oldLine: 1,
                      raw: "-const x = 1;",
                      text: "const x = 1;",
                      type: "del",
                    },
                    {
                      newLine: 1,
                      raw: "+const x = 2;",
                      text: "const x = 2;",
                      type: "add",
                    },
                  ],
                  newLines: 5,
                  newStart: 1,
                  oldLines: 2,
                  oldStart: 1,
                  rawPatch: "",
                },
              ],
              id: "file_mem",
              newPath: "src/memory.ts",
              oldPath: "src/memory.ts",
              status: "modified",
            },
          ],
          branches: async () => ({
            current: "main",
            local: ["main"],
            remote: ["origin/main"],
          }),
          log: async () => [],
          processesList: async () => [],
          terminalBuffer: async () => ({ buffer: "", running: false }),
          remoteStatus: async () => ({
            aheadCount: 1,
            checkedAt: "2026-11-27T08:00:00.000Z",
            currentBranch: "main",
            defaultBranch: "main",
            remoteUrl: "https://github.com/owner/core-lib.git",
            status: "ahead",
            summary: "Ahead of origin/main by 1 commit",
          }),
          exportPreview: async () => {
            actions.push({ type: "exportPreview" });
            return {
              cleanApply: true,
              files: [{ path: "src/memory.ts", status: "modified" }],
              patch: "",
              summary: "1 file modified",
              targetPath: "D:\\core-lib",
            };
          },
          exportApply: async () => {
            actions.push({ type: "exportApply" });
            return {
              appliedFiles: 1,
              summary: "Applied 1 file to D:\\core-lib.",
              targetPath: "D:\\core-lib",
            };
          },
          commit: async (_id: string, message: string) => {
            actions.push({ type: "commit", value: message });
            return `Committed "${message}".`;
          },
          push: async (_id: string, branch: string) => {
            actions.push({ type: "push", value: branch });
            return `Pushed ${branch}.`;
          },
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "Refactor memory", exact: true })
    .click();

  // Collapsed tool step target previews visible immediately without expanding
  const stepsList = page.locator(".tool-steps-list");
  await expect(stepsList).toContainText("Read package.json");
  await expect(stepsList).toContainText("Replaced text in src/memory.ts");
  await expect(stepsList).toContainText("Edited src/index.ts");
  await expect(stepsList).toContainText("Ran pnpm test");
  await expect(stepsList).toContainText("Checked GitHub status");

  // Turn diff summary chip opens Code SplitPane in one click
  const summaryChip = page.getByRole("button", {
    name: "Review or undo",
  });
  await expect(summaryChip).toBeVisible();
  await summaryChip.click();

  const pane = page.getByRole("complementary", {
    name: /Changes · core-lib/,
  });
  await expect(pane).toBeVisible();

  // Sticky footer controls: Copy to my folder (with inline preview confirmation), Commit, Push, Open in Code
  const footer = pane.getByRole("region", {
    name: "Code landing actions",
  });
  await expect(footer).toContainText("1 file");
  await expect(footer).toContainText("+4");
  await expect(footer).toContainText("-1");

  await footer
    .getByRole("button", { name: /^Copy (changes )?to my folder$/u })
    .click();
  const confirmBox = footer.getByRole("region", {
    name: "Copy changes to my folder",
  });
  await expect(confirmBox).toContainText("src/memory.ts");
  await confirmBox.getByRole("button", { name: "Copy them" }).click();
  await expect(footer).toContainText("Applied 1 file to D:\\core-lib.");

  await footer.getByRole("button", { name: "Commit" }).click();
  await footer.getByLabel("Commit message").fill("feat: update memory cache");
  await footer.getByRole("button", { name: "Confirm" }).click();
  await expect(footer).toContainText('Committed "feat: update memory cache".');

  await footer.getByRole("button", { name: "Push" }).click();
  await expect(footer).toContainText("Pushed main.");

  await footer.getByRole("button", { name: "Open folder" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "core-lib" }),
  ).toBeVisible();

  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          __landingProbe: { actions: Array<{ type: string; value?: string }> };
        }
      ).__landingProbe,
  );
  expect(probe.actions).toEqual([
    { type: "exportPreview" },
    { type: "exportApply" },
    { type: "commit", value: "feat: update memory cache" },
    { type: "push", value: "main" },
  ]);
});

test("Direct mode hides Copy to my folder, auth_required pill opens Connections, and mismatched/failed tool steps never leave Running cards stuck", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const ws = {
      baseBranch: "main",
      baseCommit: "d".repeat(40),
      checkpoints: [],
      createdAt: "2026-11-27T08:00:00.000Z",
      id: "ws_direct_1",
      projectId: "project_code_fixture",
      mode: "direct",
      name: "direct-repo",
      source: {
        hostPath: "D:\\direct-repo",
        kind: "folder",
        label: "direct-repo",
      },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        project: {
          getCatalogue: async () => ({
            projects: [
              {
                id: "project_code_fixture",
                name: "Code fixture",
                status: "active",
              },
            ],
            revision: 1,
            selectedProjectId: "project_code_fixture",
          }),
        },
        chat: {
          listConversations: async () => [],
          getConversation: async () => ({
            id: "conv-direct-1",
            title: "Direct review",
            pinned: false,
            updatedAt: "2026-11-27T08:00:00.000Z",
            messages: [],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            const identity = {
              attemptId: "att-d-1",
              conversationId: "conv-direct-1",
              requestId: "req-d-1",
              runId: "run-direct-1",
              streamId: "str-d-1",
              taskId: "task-d-1",
            };
            onEvent({ accepted: true, ...identity });
            // Running step with synthetic ID followed by completed step with call ID
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.tool_progress",
                toolProgress: {
                  label: "Reading code…",
                  phase: "running",
                  round: 1,
                  status: "running",
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.tool_progress",
                toolProgress: {
                  durationMs: 28,
                  id: "call_read_1",
                  label: "Read code",
                  phase: "completed",
                  round: 1,
                  status: "completed",
                  toolName: "code.read",
                },
              },
            });
            // Second step still running when stream fails
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.tool_progress",
                toolProgress: {
                  id: "call_grep_2",
                  label: "Searching code…",
                  phase: "running",
                  round: 2,
                  status: "running",
                  toolName: "code.grep",
                },
              },
            });
            onEvent({
              ...identity,
              error:
                "Your subscription hit a temporary rate or usage limit. Try again shortly or switch to another model.",
            });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
        code: {
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [
            {
              additions: 1,
              deletions: 0,
              displayPath: "src/main.ts",
              headers: [],
              hunks: [],
              id: "file_main",
              newPath: "src/main.ts",
              oldPath: "src/main.ts",
              status: "modified",
            },
          ],
          branches: async () => ({
            current: "main",
            local: ["main"],
            remote: ["origin/main"],
          }),
          log: async () => [],
          processesList: async () => [],
          terminalBuffer: async () => ({ buffer: "", running: false }),
          remoteStatus: async () => ({
            checkedAt: "2026-11-27T08:00:00.000Z",
            currentBranch: "main",
            defaultBranch: "main",
            remoteUrl: "https://github.com/owner/direct-repo.git",
            status: "auth_required",
            summary: "Sign in to GitHub to check sync status",
          }),
          exportPreview: async () => ({
            cleanApply: true,
            files: [],
            patch: "",
            summary: "",
            targetPath: "D:\\direct-repo",
          }),
          exportApply: async () => ({
            appliedFiles: 0,
            summary: "",
            targetPath: "D:\\direct-repo",
          }),
          commit: async () => "Committed.",
          push: async () => "Pushed.",
        },
      },
    });
  });

  await page.goto("/");

  // 1. Chat repo bar displays calm "Connect GitHub to check sync" pill button (never "Remote unreachable")
  const folder = page.getByLabel("Active folder");
  await expect(folder).toBeVisible();
  const authBtn = folder.getByRole("button", {
    name: "Connect GitHub to check sync",
  });
  await expect(authBtn).toBeVisible();
  await expect(folder).not.toContainText("Remote unreachable");

  // 2. Open SplitPane: mode === "direct" hides "Copy to my folder" while keeping Commit, Push, Open in Code
  await page.getByRole("button", { name: "Open changes" }).click();
  const footer = page.getByRole("region", { name: "Code landing actions" });
  await expect(footer).toBeVisible();
  await expect(
    footer.getByRole("button", { name: /^Copy (changes )?to my folder$/u }),
  ).toHaveCount(0);
  await expect(footer.getByRole("button", { name: "Commit" })).toBeVisible();
  await expect(footer.getByRole("button", { name: "Push" })).toBeVisible();
  await expect(
    footer.getByRole("button", { name: "Open folder" }),
  ).toBeVisible();

  // 3. Stream with mismatched running/completed IDs + terminal error leaves ZERO stuck Running cards
  await page.getByLabel("Message Teyrin").fill("Review direct-repo");
  await page.getByRole("button", { name: "Send message" }).click();
  const stepsList = page.locator(".tool-steps-list");
  await expect(stepsList).toBeVisible();
  await expect(stepsList.locator(".tool-step-card")).toHaveCount(2);
  await expect(stepsList.getByText("Done", { exact: true })).toHaveCount(1);
  await expect(stepsList.getByText("Failed", { exact: true })).toHaveCount(1);
  await expect(stepsList.getByText("Running", { exact: true })).toHaveCount(0);

  // 4. The folder page: Copy to my folder hidden, auth_required button navigates to Connections
  await openFolderPage(page, "direct-repo");
  await expect(
    page.getByRole("heading", { level: 1, name: "direct-repo" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Copy (changes )?to my folder$/u }),
  ).toHaveCount(0);

  await page
    .getByRole("button", { name: "Connect GitHub to check sync" })
    .click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Connections" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("A folder opened in place defaults to this computer and can switch to the sandbox", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    (window as unknown as { __execCalls: unknown[] }).__execCalls = calls;
    let execution: "sandbox" | "host" = "host";
    const ws = () => ({
      baseBranch: "main",
      baseCommit: "e".repeat(40),
      checkpoints: [],
      createdAt: "2026-12-03T08:00:00.000Z",
      execution,
      id: "ws_exec_1",
      mode: "direct",
      name: "tracker",
      source: {
        hostPath: "/Users/owner/tracker",
        kind: "folder",
        label: "tracker",
      },
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          delete: async () => [],
          setPinned: async () => ({}),
        },
        code: {
          state: async () => ({
            activeWorkspaceId: "ws_exec_1",
            workspaces: [ws()],
          }),
          select: async () => ({
            activeWorkspaceId: "ws_exec_1",
            workspaces: [ws()],
          }),
          setExecution: async (id: string, target: "sandbox" | "host") => {
            calls.push([id, target]);
            execution = target;
            return { activeWorkspaceId: "ws_exec_1", workspaces: [ws()] };
          },
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          diff: async () => "",
          parsedDiff: async () => [],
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
  await openFolderPage(page, "tracker");
  // This computer is the plain case, so only the sandbox is labelled.
  const bar = page.locator(".folder-bar");
  await expect(bar).toBeVisible();
  await expect(bar.getByText("Sandbox", { exact: true })).toHaveCount(0);
  await page
    .getByRole("button", { name: "More actions for tracker" })
    .last()
    .click();
  await page
    .getByRole("menuitem", { name: /^Run commands in a sandbox/u })
    .click();
  await expect(bar.getByText("Sandbox", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __execCalls: unknown[] }).__execCalls,
    ),
  ).toEqual([["ws_exec_1", "sandbox"]]);
});

test("Composer Bypass permissions pill toggles cleanly via toolApprovals.bypassPermissions", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let enabled = false;
    const calls: boolean[] = [];
    (window as unknown as { __bypassCalls: boolean[] }).__bypassCalls = calls;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          delete: async () => [],
          setPinned: async () => ({}),
        },
        toolApprovals: {
          alwaysAllowed: async () => [],
          askAgain: async () => [],
          resetAll: async () => [],
          bypassPermissions: {
            get: async () => ({ enabled }),
            set: async (next: boolean) => {
              calls.push(next);
              enabled = next;
              return { enabled };
            },
          },
        },
      },
    });
  });

  await page.goto("/");
  const askBtn = page.getByRole("button", { name: "Ask" });
  await expect(askBtn).toBeVisible();
  await expect(askBtn).toHaveAttribute("aria-pressed", "false");
  await askBtn.click();

  const onBtn = page.getByRole("button", { name: "Not asking" });
  await expect(onBtn).toBeVisible();
  await expect(onBtn).toHaveAttribute("aria-pressed", "true");
  await onBtn.click();

  await expect(page.getByRole("button", { name: "Ask" })).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __bypassCalls: boolean[] }).__bypassCalls,
    ),
  ).toEqual([true, false]);
});

test("A coding reply that made a web page offers to show it, in the built-in browser", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const seen: unknown[] = [];
    (window as unknown as Record<string, unknown>)["__seen"] = seen;
    const ws = {
      checkpoints: [],
      createdAt: "2026-12-30T08:00:00.000Z",
      id: "ws_page",
      mode: "host",
      name: "my-site",
      source: { hostPath: "/tmp/my-site", kind: "folder", label: "my-site" },
    };
    const reply = (id: string, path: string) => ({
      artifacts: [],
      assistantMessageId: `a-${id}`,
      attemptId: `att-${id}`,
      citations: [],
      partialText: "",
      partialTextTruncated: false,
      runId: `run-${id}`,
      status: "completed",
      toolSteps: [
        {
          argsPreview: JSON.stringify({ path }),
          id: `step-${id}`,
          label: "Editing code…",
          name: "code.edit",
          phase: "completed",
          round: 1,
          status: "completed",
        },
      ],
      unavailableSourceCount: 0,
    });
    const conv = {
      codeWorkspaceId: ws.id,
      id: "conv-page",
      messages: [
        { content: "Fix the sums", id: "u-1", role: "user" },
        { content: "Done.", id: "a-1", role: "assistant", runId: "run-1" },
        { content: "Now a page", id: "u-2", role: "user" },
        { content: "Built it.", id: "a-2", role: "assistant", runId: "run-2" },
      ],
      pinned: false,
      runs: [reply("1", "src/sums.js"), reply("2", "site/index.html")],
      title: "My site",
      updatedAt: "2026-12-30T08:00:00.000Z",
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => conv,
          listConversations: async () => [conv],
        },
        code: {
          diff: async () => "",
          onChanged: () => () => undefined,
          onTerminalOutput: () => () => undefined,
          parsedDiff: async () => [],
          seePage: async (...args: unknown[]) => {
            seen.push(args);
          },
          select: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
          state: async () => ({ activeWorkspaceId: ws.id, workspaces: [ws] }),
        },
      },
    });
  });
  await page.goto("/");
  await page.locator(".sidebar__chat-btn", { hasText: "My site" }).click();
  await expect(page.getByTestId("result-card")).toHaveCount(2);
  // Only the reply with a page in it offers one.
  const see = page.getByRole("button", { name: "See the page" });
  await expect(see).toHaveCount(1);
  await see.click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __seen: unknown[] }).__seen,
    ),
  ).toEqual([["ws_page", "site/index.html"]]);
  await expect(
    page.getByRole("complementary", { name: "Browser" }),
  ).toBeVisible();
});
