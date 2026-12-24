import { expect, test } from "@playwright/test";
import { resolveAutoChatMode } from "../../src/renderer/services/chat-mode";

test("Auto honors an explicit Orchestrate request in a linked folder", () => {
  const request =
    "PantryTrack iPhone packaging. In this linked folder, use Orchestrate to finish the app.";
  expect(resolveAutoChatMode(request, true)).toBe("orchestrate");
  expect(resolveAutoChatMode(request, false)).toBe("ask");
  expect(
    resolveAutoChatMode("Use Orchestrate mode for a read-only review.", true),
  ).toBe("ask");
  expect(
    resolveAutoChatMode(
      "Please make a plan first. Use Orchestrate mode later.",
      true,
    ),
  ).toBe("plan");
  expect(
    resolveAutoChatMode("Do not use Orchestrate to change the app.", true),
  ).toBe("ask");
});

test("a resumed goal updates the saved chat after its original stream closed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const summary = {
      workPackageId: "goal-saved",
      goalRunId: "goal-saved",
      runUntilComplete: true,
      status: "paused",
      currentStage: "paused",
      goal: "Build the pantry app",
      canResume: true,
      goalSteps: [{ id: "build", title: "Build the app", status: "failed" }],
    };
    const conversation = {
      id: "chat-saved",
      title: "Saved pantry run",
      updatedAt: "2026-12-04T12:00:00.000Z",
      messages: [
        {
          role: "assistant",
          content: "Goal run paused after a failed build.",
          runId: "run-saved",
        },
      ],
      runs: [
        {
          runId: "run-saved",
          status: "completed",
          citations: [],
          artifacts: [],
          orchestration: summary,
        },
      ],
    };
    Object.defineProperty(window, "teyrin", {
      value: {
        chat: {
          listConversations: async () => [conversation],
          getConversation: async () => conversation,
        },
        orchestrate: {
          onGoalChanged: (listener: (event: unknown) => void) => {
            Object.defineProperty(window, "__publishGoal", { value: listener });
            return () => undefined;
          },
          resumeGoalRun: async () => ({ status: "running" }),
        },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "Saved pantry run", exact: true })
    .click();
  const card = page.getByTestId("orchestration-card");
  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Paused",
  );
  await card.getByRole("button", { name: "Resume", exact: true }).click();

  await page.evaluate(() => {
    const publish = (
      window as unknown as { __publishGoal: (event: unknown) => void }
    ).__publishGoal;
    const orchestration = {
      workPackageId: "goal-saved",
      goalRunId: "goal-saved",
      runUntilComplete: true,
      status: "awaiting_merge_approval",
      currentStage: "awaiting_merge_approval",
      goal: "Build the pantry app",
      goalSteps: [{ id: "build", title: "Build the app", status: "completed" }],
      checks: [{ name: "swift test", passed: true }],
    };
    publish({
      conversationId: "chat-saved",
      runId: "other-run",
      orchestration: { ...orchestration, goal: "Other run" },
    });
    publish({
      conversationId: "chat-saved",
      runId: "run-saved",
      orchestration,
    });
  });

  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Awaiting merge approval",
  );
  await expect(card).toContainText("Verifier checks (1/1 passed)");
  await expect(card).not.toContainText("Other run");
  await expect(
    page.getByText("Goal run paused after a failed build."),
  ).toBeHidden();
});

test("Orchestrate mode sends chatMode and renders live OrchestrationCard across streaming, completion, and reconciliation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const startCalls: unknown[] = [];
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;

    (window as unknown as Record<string, unknown>).__orchProbe = {
      startCalls,
    };
    (window as unknown as Record<string, unknown>).__emitOrch = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    const savedConversation = {
      id: "conv-orch-1",
      title: "Orchestrated fix",
      pinned: false,
      updatedAt: "2026-12-01T11:30:00.000Z",
      messages: [
        { role: "user", content: "Fix the failing parser test" },
        { role: "assistant", content: "All checks passed and merged cleanly." },
      ],
      runs: [
        {
          runId: "run-orch-1",
          attemptId: "att-1",
          status: "completed",
          partialText: "",
          partialTextTruncated: false,
          unavailableSourceCount: 0,
          citations: [],
          artifacts: [],
        },
      ],
    };

    let runSeq = 0;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        orchestrate: {
          review: async () => ({
            text: "diff --git a/parser.js b/parser.js\n+export const fixed = true;",
            truncated: false,
          }),
        },
        chat: {
          listConversations: async () => [savedConversation],
          getConversation: async () => savedConversation,
          delete: async () => [],
          setPinned: async () => savedConversation,
          start: async (input: unknown, onEvent: (ev: unknown) => void) => {
            runSeq += 1;
            startCalls.push(input);
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: `att-${runSeq}`,
              conversationId: "conv-orch-1",
              requestId: `req-${runSeq}`,
              runId: `run-orch-${runSeq}`,
              streamId: `str-${runSeq}`,
              taskId: `task-${runSeq}`,
            };
            onEvent({ accepted: true, ...activeIdentity });
            return {
              dispose: () => undefined,
              identity: activeIdentity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  // 1. Everyday mode menu shows Auto only; all 4 explicit modes (Ask/Plan/Build/Orchestrate)
  // sit behind the Advanced mode override toggle.
  await page.getByTestId("composer-tools-btn").click();
  await expect(
    page.getByTestId("composer-tools-popover").locator('[data-mode="auto"]'),
  ).toBeVisible();
  await expect(
    page.getByTestId("composer-tools-popover").locator('[data-mode="plan"]'),
  ).toBeHidden();
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  await expect(
    page.getByTestId("composer-tools-popover").locator('[data-mode="plan"]'),
  ).toBeVisible();
  const orchestrateBtn = page
    .getByTestId("composer-tools-popover")
    .locator('[data-mode="orchestrate"]');
  await expect(orchestrateBtn).toBeVisible();
  await expect(orchestrateBtn).toHaveAttribute(
    "title",
    "Frontier architect → isolated local worktree → independent verifier → approved merge",
  );
  await orchestrateBtn.click();
  await expect(page.locator('[data-active-mode="orchestrate"]')).toBeVisible();

  const composer = page.getByLabel("Message Teyrin");
  await expect(composer).toHaveAttribute(
    "placeholder",
    "Describe a larger task for Teyrin's team to plan, work on, and check…",
  );

  await composer.fill("Fix the failing parser test");
  await page.getByRole("button", { name: "Send message" }).click();

  // Confirm chatMode: "orchestrate" was forwarded to window.teyrin.chat.start
  const startCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __orchProbe: { startCalls: Record<string, unknown>[] };
        }
      ).__orchProbe.startCalls,
  );
  expect(startCalls[0]).toMatchObject({
    chatMode: "orchestrate",
    prompt: "Fix the failing parser test",
  });

  // 2. Emit live orchestration.updated events during streaming
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitOrch: (ev: unknown) => void })
      .__emitOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-1",
        status: "architecting",
        currentStage: "architecting",
        goal: "Fix parser edge case",
        localAttempts: 0,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.02,
        maxSpendUsd: 2.0,
      },
    });
  });

  const card = page.getByTestId("orchestration-card").first();
  await expect(card).toBeVisible();
  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Architecting",
  );
  await expect(card).toContainText("$0.02 / $2.00");

  // Progress into repairing with branch, repair counter, cloud escalation, and checks
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitOrch: (ev: unknown) => void })
      .__emitOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-1",
        status: "repairing",
        currentStage: "repairing",
        goal: "Fix parser edge case",
        baseBranch: "main",
        worktreeBranch: "teyrin/wp-1-parser",
        localAttempts: 2,
        maxLocalRepairAttempts: 2,
        cloudEscalated: true,
        spentUsd: 0.14,
        maxSpendUsd: 2.0,
        escalationReason: "Local worker hit type error after attempt 1",
        checks: [
          {
            name: "typecheck",
            passed: false,
            summary: "1 TS error in parser.ts",
          },
          { name: "lint", passed: true },
        ],
      },
    });
  });

  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Repairing",
  );
  await expect(card).toContainText("teyrin/wp-1-parser");
  await expect(card).toContainText("Repairs: 1/2");
  await expect(card).toContainText("$0.14 / $2.00");
  await expect(card).toContainText("Cloud escalated");

  // Expand progressive disclosure details to verify checks & escalation reason
  await card.getByText("Verifier checks (1/2 passed)").click();
  await expect(card).toContainText("1 TS error in parser.ts");
  await expect(card).toContainText(
    "Local worker hit type error after attempt 1",
  );

  // 3. Complete run with final orchestration summary and verify preservation after hydration
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitOrch: (ev: unknown) => void })
      .__emitOrch;
    emit({
      type: "chat.delta",
      content: "All checks passed and merged cleanly.",
    });
    emit({
      type: "chat.completed",
      orchestration: {
        workPackageId: "wp-1",
        status: "completed",
        currentStage: "completed",
        goal: "Fix parser edge case",
        baseBranch: "main",
        worktreeBranch: "teyrin/wp-1-parser",
        localAttempts: 1,
        maxLocalRepairAttempts: 2,
        cloudEscalated: true,
        spentUsd: 0.25,
        maxSpendUsd: 2.0,
        verificationPassed: true,
        verificationSummary: "All 2 verifier checks passed.",
        mergeCommitSha: "abcdef1234567890",
        checks: [
          { name: "typecheck", passed: true },
          { name: "lint", passed: true },
        ],
      },
    });
  });

  await expect(
    page.getByText("All checks passed and merged cleanly."),
  ).toBeVisible();
  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Merged & verified",
  );
  await expect(card).toContainText("Merged abcdef1");
  // Completed orchestration auto-collapses into a calm 1-line verified receipt; expanding reveals full checks & diff button
  await expect(
    card.getByTestId("orchestration-collapse-toggle"),
  ).toHaveAttribute("aria-expanded", "false");
  await card.getByTestId("orchestration-collapse-toggle").click();
  await expect(
    card.getByTestId("orchestration-collapse-toggle"),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(card).toContainText("All 2 verifier checks passed.");
  await expect(
    card.getByTestId("orchestration-mission-control-btn"),
  ).toBeVisible();
  await card.getByRole("button", { name: "Review worktree diff" }).click();
  const worktree = page.getByRole("complementary", { name: "Worktree diff" });
  await expect(worktree.getByLabel("Changes preview")).toContainText(
    "export const fixed = true;",
  );
  await expect(worktree.getByRole("button", { name: "Push" })).toHaveCount(0);
  await worktree.getByRole("button", { name: "Close side panel" }).click();

  // 4. Verify needs_reconciliation amber callout on a second turn
  await composer.fill("Merge branch with interrupted external step");
  await page.getByRole("button", { name: "Send message" }).click();
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitOrch: (ev: unknown) => void })
      .__emitOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-2",
        status: "needs_reconciliation",
        currentStage: "merging",
        goal: "Merge branch safely",
        worktreeBranch: "teyrin/wp-2-merge",
        localAttempts: 0,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.08,
        maxSpendUsd: 2.0,
        reconciliationPendingCount: 1,
      },
    });
  });

  const reconciliationCallout = page.getByTestId(
    "orchestration-reconciliation-callout",
  );
  await expect(reconciliationCallout).toBeVisible();
  await expect(reconciliationCallout).toContainText(
    "Action interrupted — review before retrying",
  );
  await expect(reconciliationCallout).toContainText("1 pending item");
});

test("OrchestrationCard fixes Repairs 3/2 off-by-one and formats legacy maxWallClockMs timeouts in plain English", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;

    (window as unknown as Record<string, unknown>).__emitOrch = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          delete: async () => [],
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: "att-1",
              conversationId: "conv-orch-fix",
              requestId: "req-1",
              runId: "run-orch-fix",
              streamId: "str-1",
              taskId: "task-1",
            };
            onEvent({ accepted: true, ...activeIdentity });
            return {
              dispose: () => undefined,
              identity: activeIdentity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  await page.getByTestId("composer-tools-btn").click();
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  await page
    .getByTestId("composer-tools-popover")
    .locator('[data-mode="orchestrate"]')
    .click();

  await page.getByLabel("Message Teyrin").fill("Run local model repair");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() => {
    const emit = (window as unknown as { __emitOrch: (ev: unknown) => void })
      .__emitOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-repairs",
        status: "failed",
        currentStage: "repairing",
        goal: "Refactor slow local-model task",
        worktreeBranch: "teyrin/wp-repairs",
        localAttempts: 3,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.0,
        maxSpendUsd: 2.0,
        verificationSummary:
          "Local worker failed: step exceeded maxWallClockMs (900000ms).",
      },
    });
  });

  const card = page.getByTestId("orchestration-card").first();
  await expect(card).toBeVisible();
  await expect(card.getByTestId("orchestration-repairs-pill")).toHaveText(
    "Repairs: 2/2",
  );
  await expect(card).not.toContainText("Repairs: 3/2");
  await expect(card).toContainText(
    "Stopped after 15 minutes (time limit reached). Enable 'Run until complete' for longer local-model tasks.",
  );
  await expect(card).not.toContainText("maxWallClockMs");
});

test("Orchestrate runs continuously by default without a redundant Run until complete toggle, and live Goal Run checklist + Pause / Resume / Stop work end-to-end", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const startCalls: unknown[] = [];
    const controlCalls: { action: string; goalRunId: string }[] = [];
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;

    (window as unknown as Record<string, unknown>).__goalProbe = {
      startCalls,
      controlCalls,
    };
    (window as unknown as Record<string, unknown>).__emitGoal = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          delete: async () => [],
          start: async (input: unknown, onEvent: (ev: unknown) => void) => {
            startCalls.push(input);
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: "att-goal-1",
              conversationId: "conv-goal-1",
              requestId: "req-goal-1",
              runId: "run-goal-1",
              streamId: "str-goal-1",
              taskId: "task-goal-1",
            };
            onEvent({ accepted: true, ...activeIdentity });
            return {
              dispose: () => undefined,
              identity: activeIdentity,
              stop: async () => true,
            };
          },
        },
        orchestrate: {
          listReconciliations: async () => [],
          resolveReconciliation: async () => ({}),
          listGoalRuns: async () => [],
          pauseGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "pause", goalRunId });
            return {
              status: "paused",
              canPause: false,
              canResume: true,
              pausedReason: "Paused by owner while inspecting checkpoint 3.",
            };
          },
          resumeGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "resume", goalRunId });
            return {
              status: "implementing",
              canPause: true,
              canResume: false,
              pausedReason: "",
            };
          },
          stopGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "stop", goalRunId });
            return {
              status: "cancelled",
              canPause: false,
              canResume: false,
              pausedReason: "Stopped by owner.",
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  // No separate Run until complete toggle in default Chat mode
  await expect(
    page.getByTestId("composer-run-until-complete-toggle"),
  ).toHaveCount(0);

  // Switch to Orchestrate mode -> clear description and zero redundant toggle in toolbar or '+' menu
  await page.getByTestId("composer-tools-btn").click();
  const popover = page.getByTestId("composer-tools-popover");
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  const orchestrateOption = popover.locator('[data-mode="orchestrate"]');
  await expect(orchestrateOption).toContainText(
    "Builds in a worktree until done",
  );
  await orchestrateOption.click();

  await expect(page.locator('[data-active-mode="orchestrate"]')).toBeVisible();
  await expect(
    page.getByTestId("composer-run-until-complete-toggle"),
  ).toHaveCount(0);

  await page.getByTestId("composer-tools-btn").click();
  await expect(
    page.getByTestId("composer-tools-run-until-complete"),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Send message and confirm runUntilComplete: true is forwarded automatically
  await page
    .getByLabel("Message Teyrin")
    .fill("Migrate all 7 service modules and verify tests");
  await page.getByRole("button", { name: "Send message" }).click();

  const startCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __goalProbe: { startCalls: Record<string, unknown>[] };
        }
      ).__goalProbe.startCalls,
  );
  expect(startCalls[0]).toMatchObject({
    chatMode: "orchestrate",
    runUntilComplete: true,
    prompt: "Migrate all 7 service modules and verify tests",
  });

  // Emit live Goal Run progress update (Step 3 of 7, 14m elapsed)
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitGoal: (ev: unknown) => void })
      .__emitGoal;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-goal-1",
        goalRunId: "goal-run-42",
        runUntilComplete: true,
        status: "implementing",
        currentStage: "implementing",
        goal: "Migrate all 7 service modules",
        localAttempts: 1,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.45,
        maxSpendUsd: 5.0,
        completedSteps: 2,
        totalSteps: 7,
        elapsedMs: 14 * 60_000,
        canPause: true,
        canResume: false,
        goalSteps: [
          { id: "s1", title: "Audit module exports", status: "completed" },
          { id: "s2", title: "Update contracts schema", status: "completed" },
          { id: "s3", title: "Migrate billing adapter", status: "running" },
          { id: "s4", title: "Migrate auth adapter", status: "pending" },
          { id: "s5", title: "Update retry helpers", status: "failed" },
          { id: "s6", title: "Check rate limiter", status: "paused" },
          { id: "s7", title: "Run full verification", status: "pending" },
        ],
      },
    });
  });

  const card = page.getByTestId("orchestration-card").first();
  await expect(card.getByTestId("orchestration-goal-mode-badge")).toHaveText(
    "Run until complete",
  );
  await expect(card.getByTestId("orchestration-step-counter")).toHaveText(
    "Step 3 of 7",
  );
  await expect(card.getByTestId("orchestration-elapsed")).toHaveText("14m");
  await expect(card).toContainText("$0.45 / $5.00");

  const stepsList = card.getByTestId("orchestration-goal-steps");
  await expect(stepsList.locator('[data-step-id="s1"]')).toHaveAttribute(
    "data-step-status",
    "completed",
  );
  await expect(stepsList.locator('[data-step-id="s3"]')).toHaveAttribute(
    "data-step-status",
    "running",
  );
  await expect(stepsList.locator('[data-step-id="s4"]')).toHaveAttribute(
    "data-step-status",
    "pending",
  );
  await expect(stepsList.locator('[data-step-id="s5"]')).toHaveAttribute(
    "data-step-status",
    "failed",
  );
  await expect(stepsList.locator('[data-step-id="s6"]')).toHaveAttribute(
    "data-step-status",
    "paused",
  );

  // Pause -> displays pausedReason & Resume button
  await card.getByTestId("orchestration-goal-pause-btn").click();
  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Paused",
  );
  await expect(card.getByTestId("orchestration-paused-callout")).toContainText(
    "Paused by owner while inspecting checkpoint 3.",
  );
  await expect(card.getByTestId("orchestration-goal-resume-btn")).toBeVisible();

  // Resume -> clears paused callout & restores Pause button
  await card.getByTestId("orchestration-goal-resume-btn").click();
  await expect(card.getByTestId("orchestration-paused-callout")).toHaveCount(0);
  await expect(card.getByTestId("orchestration-goal-pause-btn")).toBeVisible();

  // Emit long duration (2h 18m) & stalled pausedReason, then Stop
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitGoal: (ev: unknown) => void })
      .__emitGoal;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-goal-1",
        goalRunId: "goal-run-42",
        runUntilComplete: true,
        status: "paused",
        currentStage: "repairing",
        goal: "Migrate all 7 service modules",
        localAttempts: 3,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 1.2,
        maxSpendUsd: 5.0,
        completedSteps: 3,
        totalSteps: 7,
        elapsedMs: (2 * 60 + 18) * 60_000,
        canPause: false,
        canResume: true,
        pausedReason: "Stalled after repeated test failures on step 4.",
        goalSteps: [
          { id: "s1", title: "Audit module exports", status: "completed" },
          { id: "s2", title: "Update contracts schema", status: "completed" },
          { id: "s3", title: "Migrate billing adapter", status: "completed" },
          { id: "s4", title: "Migrate auth adapter", status: "paused" },
        ],
      },
    });
  });

  await expect(card.getByTestId("orchestration-elapsed")).toHaveText("2h 18m");
  await expect(card.getByTestId("orchestration-repairs-pill")).toHaveText(
    "Repairs: 2/2",
  );
  await expect(card.getByTestId("orchestration-paused-callout")).toContainText(
    "Stalled after repeated test failures on step 4.",
  );

  await card.getByTestId("orchestration-goal-stop-btn").click();
  await expect(card.getByTestId("orchestration-status-badge")).toHaveText(
    "Cancelled",
  );
  await expect(card.getByTestId("orchestration-paused-callout")).toHaveCount(0);
  await expect(card.getByTestId("orchestration-goal-controls")).toHaveCount(0);

  const controlCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __goalProbe: {
            controlCalls: { action: string; goalRunId: string }[];
          };
        }
      ).__goalProbe.controlCalls,
  );
  expect(controlCalls).toEqual([
    { action: "pause", goalRunId: "goal-run-42" },
    { action: "resume", goalRunId: "goal-run-42" },
    { action: "stop", goalRunId: "goal-run-42" },
  ]);
});

test("OrchestrationCard auto-expands Pipeline details on needs_verification and failed statuses", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;
    let seq = 0;

    (window as unknown as Record<string, unknown>).__emitFailOrch = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          delete: async () => [],
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            seq += 1;
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: `att-fail-${seq}`,
              conversationId: "conv-orch-fail",
              requestId: `req-fail-${seq}`,
              runId: `run-fail-${seq}`,
              streamId: `str-fail-${seq}`,
              taskId: `task-fail-${seq}`,
            };
            onEvent({ accepted: true, ...activeIdentity });
            return {
              dispose: () => undefined,
              identity: activeIdentity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  await page.getByTestId("composer-tools-btn").click();
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  await page
    .getByTestId("composer-tools-popover")
    .locator('[data-mode="orchestrate"]')
    .click();

  await page.getByLabel("Message Teyrin").fill("Verify auth tests");
  await page.getByRole("button", { name: "Send message" }).click();

  // First emit needs_verification -> details auto-expand immediately without clicking
  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitFailOrch: (ev: unknown) => void }
    ).__emitFailOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-fail-1",
        status: "needs_verification",
        currentStage: "verifying",
        goal: "Verify auth tests",
        localAttempts: 1,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.05,
        maxSpendUsd: 2.0,
        verificationPassed: false,
        verificationSummary:
          "Auth unit test suite failed on token expiry check.",
        checks: [
          {
            name: "unit-tests",
            passed: false,
            summary: "2 tests failed in auth.spec.ts",
          },
          { name: "typecheck", passed: true },
        ],
      },
    });
  });

  const firstCard = page.getByTestId("orchestration-card").first();
  const firstDetails = firstCard.getByTestId("orchestration-details");
  await expect(firstDetails).toHaveAttribute("open", "");
  await expect(
    firstCard.getByText("2 tests failed in auth.spec.ts"),
  ).toBeVisible();
  await expect(
    firstCard.getByText("Auth unit test suite failed on token expiry check."),
  ).toBeVisible();

  // Complete first turn so we can test failed status on a second turn
  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitFailOrch: (ev: unknown) => void }
    ).__emitFailOrch;
    emit({ type: "chat.completed" });
  });

  await page.getByLabel("Message Teyrin").fill("Run lint and build");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitFailOrch: (ev: unknown) => void }
    ).__emitFailOrch;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-fail-2",
        status: "failed",
        currentStage: "repairing",
        goal: "Run lint and build",
        localAttempts: 2,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.09,
        maxSpendUsd: 2.0,
        verificationPassed: false,
        verificationSummary: "Build failed with missing export.",
        checks: [
          {
            name: "build",
            passed: false,
            summary: "TS2305: Module has no exported member 'verifyToken'",
          },
        ],
      },
    });
  });

  const secondCard = page.getByTestId("orchestration-card").nth(1);
  const secondDetails = secondCard.getByTestId("orchestration-details");
  await expect(secondDetails).toHaveAttribute("open", "");
  await expect(
    secondCard.getByText("TS2305: Module has no exported member 'verifyToken'"),
  ).toBeVisible();
});

test("Agents right-hand sidebar shows live Orchestrate agents, Pause/Resume/Stop, mutual exclusivity, subagents, and works cleanly at 944x615", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const controlCalls: { action: string; goalRunId: string }[] = [];
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;
    let seq = 0;

    (window as unknown as Record<string, unknown>).__agentsProbe = {
      controlCalls,
    };
    (window as unknown as Record<string, unknown>).__emitAgentsEv = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          delete: async () => [],
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            seq += 1;
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: `att-ag-${seq}`,
              conversationId:
                seq === 1 ? "conv-agents-orch" : "conv-agents-sub",
              requestId: `req-ag-${seq}`,
              runId: `run-ag-${seq}`,
              streamId: `str-ag-${seq}`,
              taskId: `task-ag-${seq}`,
            };
            onEvent({ accepted: true, ...activeIdentity });
            return {
              dispose: () => undefined,
              identity: activeIdentity,
              stop: async () => true,
            };
          },
        },
        orchestrate: {
          listReconciliations: async () => [],
          resolveReconciliation: async () => ({}),
          listGoalRuns: async () => [],
          pauseGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "pause", goalRunId });
            return {
              status: "paused",
              canPause: false,
              canResume: true,
              pausedReason: "Paused from Agents sidebar.",
            };
          },
          resumeGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "resume", goalRunId });
            return {
              status: "implementing",
              canPause: true,
              canResume: false,
              pausedReason: "",
            };
          },
          stopGoalRun: async (goalRunId: string) => {
            controlCalls.push({ action: "stop", goalRunId });
            return {
              status: "cancelled",
              canPause: false,
              canResume: false,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  // 1. Open Agents panel in empty chat -> shows calm empty state
  const agentsToggleBtn = page.getByTestId("chat-header-agents-btn");
  await expect(agentsToggleBtn).toHaveText("Work");
  await agentsToggleBtn.click();
  const sidebar = page.getByTestId("agent-activity-sidebar");
  await expect(sidebar).toBeVisible();
  await expect(page.getByTestId("agent-sidebar-empty")).toBeVisible();
  await page.getByTestId("agent-sidebar-close-btn").click();
  await expect(sidebar).toHaveCount(0);

  // 2. Start an Orchestrate run -> sidebar auto-opens with live agent cards
  await page.getByTestId("composer-tools-btn").click();
  await page.getByTestId("composer-manual-modes").locator("summary").click();
  await page
    .getByTestId("composer-tools-popover")
    .locator('[data-mode="orchestrate"]')
    .click();

  await page.getByLabel("Message Teyrin").fill("Build agent telemetry view");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitAgentsEv: (ev: unknown) => void }
    ).__emitAgentsEv;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-agents-1",
        goalRunId: "goal-agents-1",
        runUntilComplete: true,
        status: "implementing",
        currentStage: "implementing",
        goal: "Build agent telemetry view",
        localAttempts: 1,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.04,
        maxSpendUsd: 3.0,
        canPause: true,
        canResume: false,
        goalSteps: [
          { id: "s1", title: "Design sidebar layout", status: "completed" },
          { id: "s2", title: "Wire live agent cards", status: "running" },
        ],
        agents: [
          {
            id: "ag-arch-1",
            role: "architect",
            label: "Frontier Architect",
            providerId: "antigravity-cli",
            modelId: "gemini-4-neon-high",
            status: "completed",
            currentActivity: "Planned 2 checkpointed steps",
            startedAt: "2026-12-02T15:00:00.000Z",
            finishedAt: "2026-12-02T15:00:12.000Z",
            elapsedMs: 12000,
            costUsd: 0.04,
            recentActions: ["Inspected ChatView.tsx", "Created step checklist"],
          },
          {
            id: "ag-worker-1",
            role: "local_worker",
            label: "Local Worker",
            providerId: "ollama",
            modelId: "qwen3:30b",
            status: "running",
            currentActivity: "Implementing sidebar cards and CSS tokens",
            stepTitle: "Wire live agent cards",
            startedAt: "2026-12-02T15:00:12.000Z",
            elapsedMs: 28000,
            costUsd: 0.0,
            recentActions: [
              "Edited AgentActivitySidebar.tsx",
              "Running typecheck",
            ],
          },
          {
            id: "ag-verifier-1",
            role: "verifier",
            label: "Independent Verifier",
            providerId: "antigravity-cli",
            modelId: "gemini-4-hydrogen-high",
            status: "queued",
            currentActivity: "Waiting for local worker edits",
            startedAt: "2026-12-02T15:00:12.000Z",
            costUsd: 0.0,
          },
        ],
      },
    });
  });

  await expect(sidebar).toBeVisible();
  await expect(agentsToggleBtn).toContainText("Work · 1 active");
  await expect(page.locator(".chat-topbar__agents-dot")).toBeVisible();
  await expect(page.getByTestId("agent-sidebar-count")).toHaveText(
    "1 active · 3 total",
  );

  const cards = sidebar.getByTestId("agent-sidebar-card");
  await expect(cards).toHaveCount(3);

  const archCard = cards.nth(0);
  await expect(archCard).toContainText("Frontier Architect");
  await expect(archCard.getByTestId("agent-card-model")).toHaveText(
    "Gemini 4 Neon",
  );
  await expect(archCard.getByTestId("agent-card-status")).toHaveText(
    "Completed",
  );
  await expect(archCard.getByTestId("agent-card-spend")).toHaveText("$0.04");

  const workerCard = cards.nth(1);
  await expect(workerCard).toContainText("Local Worker");
  await expect(workerCard.getByTestId("agent-card-model")).toHaveText(
    "Ollama · qwen3:30b",
  );
  await expect(workerCard.getByTestId("agent-card-status")).toHaveText(
    "Running",
  );
  await expect(workerCard).toContainText("Wire live agent cards");
  await expect(workerCard).toContainText(
    "Implementing sidebar cards and CSS tokens",
  );
  await expect(workerCard.getByTestId("agent-card-elapsed")).toHaveText("28s");
  await expect(workerCard.getByTestId("agent-card-spend")).toHaveText("$0.00");

  // Expand recentActions log
  await workerCard.getByText("Recent actions (2)").click();
  await expect(workerCard).toContainText("Edited AgentActivitySidebar.tsx");
  await expect(workerCard).toContainText("Running typecheck");

  // 3. Pause / Resume from Agents sidebar header
  await page.getByTestId("agent-sidebar-pause-btn").click();
  await expect(page.getByTestId("agent-sidebar-resume-btn")).toBeVisible();
  await expect(
    page
      .getByTestId("orchestration-card")
      .first()
      .getByTestId("orchestration-status-badge"),
  ).toHaveText("Paused");

  await page.getByTestId("agent-sidebar-resume-btn").click();
  await expect(page.getByTestId("agent-sidebar-pause-btn")).toBeVisible();

  // 4. Mutual exclusivity with Sources / Decisions drawer
  await page.getByTestId("chat-header-details-btn").click();
  await page.getByRole("menuitem", { name: "Open Sources panel" }).click();
  await expect(
    page.getByRole("complementary", { name: "Sources" }),
  ).toBeVisible();
  await expect(sidebar).toHaveCount(0);

  await agentsToggleBtn.click();
  await expect(sidebar).toBeVisible();
  await expect(
    page.getByRole("complementary", { name: "Sources" }),
  ).toHaveCount(0);

  // 5. Compact 944x615 viewport -> overlay drawer, left sidebar collapsed, zero horizontal overflow
  await page.setViewportSize({ width: 944, height: 615 });
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-sidebar-collapsed",
    "true",
  );
  const compactMetrics = await page.evaluate(() => {
    const col = document.querySelector(".chat-column")?.getBoundingClientRect();
    const drawerEl = document.querySelector(
      '[data-testid="agent-activity-sidebar"]',
    );
    const drawerStyle = drawerEl ? window.getComputedStyle(drawerEl) : null;
    const header = document.querySelector(".chat-topbar");
    return {
      colWidth: col?.width ?? 0,
      drawerPosition: drawerStyle?.position ?? "",
      docOverflow:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
      headerOverflow: header
        ? header.scrollWidth > header.clientWidth + 1
        : false,
    };
  });
  expect(compactMetrics.colWidth).toBeGreaterThanOrEqual(500);
  expect(compactMetrics.drawerPosition).toBe("absolute");
  expect(compactMetrics.docOverflow).toBe(false);
  expect(compactMetrics.headerOverflow).toBe(false);

  // 6. Manual close prevents auto-reopen on subsequent updates in the same run
  await page.getByTestId("agent-sidebar-close-btn").click();
  await expect(sidebar).toHaveCount(0);

  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitAgentsEv: (ev: unknown) => void }
    ).__emitAgentsEv;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-agents-1",
        goalRunId: "goal-agents-1",
        runUntilComplete: true,
        status: "verifying",
        currentStage: "verifying",
        goal: "Build agent telemetry view",
        localAttempts: 1,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.05,
        maxSpendUsd: 3.0,
        canPause: true,
        canResume: false,
        agents: [
          {
            id: "ag-arch-1",
            role: "architect",
            label: "Frontier Architect",
            providerId: "antigravity-cli",
            modelId: "gemini-4-neon-high",
            status: "completed",
            currentActivity: "Planned 2 checkpointed steps",
            startedAt: "2026-12-02T15:00:00.000Z",
            costUsd: 0.04,
          },
          {
            id: "ag-worker-1",
            role: "local_worker",
            label: "Local Worker",
            providerId: "ollama",
            modelId: "qwen3:30b",
            status: "completed",
            currentActivity: "Finished local edits",
            startedAt: "2026-12-02T15:00:12.000Z",
            costUsd: 0.0,
          },
          {
            id: "ag-verifier-1",
            role: "verifier",
            label: "Independent Verifier",
            providerId: "antigravity-cli",
            modelId: "gemini-4-hydrogen-high",
            status: "completed",
            currentActivity: "All checks passed",
            startedAt: "2026-12-02T15:00:40.000Z",
            costUsd: 0.01,
          },
        ],
      },
    });
    emit({ type: "chat.completed" });
  });

  // Still closed after manual close; header toggle displays total count
  await expect(sidebar).toHaveCount(0);
  await expect(agentsToggleBtn).toHaveText("Work");

  // 7. Stop button test on Goal Run (re-open and stop) & verify subagent aggregation in a new regular chat
  await page.setViewportSize({ width: 1280, height: 720 });
  // New chats start in Auto mode.
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(
    page.getByRole("button", { name: "Switch back to Auto mode" }),
  ).toHaveCount(0);
  await page
    .getByLabel("Message Teyrin")
    .fill("Research API usage via subagent");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitAgentsEv: (ev: unknown) => void }
    ).__emitAgentsEv;
    emit({
      type: "chat.tool_progress",
      toolProgress: {
        id: "sub-tool-1",
        toolName: "subagent_research",
        label: "Codebase Research Subagent",
        phase: "running",
        status: "running",
        argsPreview: "Inspecting chat-bridge.ts and ChatView.tsx",
        round: 1,
      },
    });
  });

  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByTestId("agent-sidebar-card")).toHaveCount(1);
  await expect(sidebar).toContainText("Codebase Research Subagent");
  await expect(agentsToggleBtn).toContainText("Work · 1 active");

  await page.evaluate(() => {
    const emit = (
      window as unknown as { __emitAgentsEv: (ev: unknown) => void }
    ).__emitAgentsEv;
    emit({
      type: "chat.tool_progress",
      toolProgress: {
        id: "sub-tool-1",
        toolName: "subagent_research",
        label: "Codebase Research Subagent",
        phase: "completed",
        status: "completed",
        outputPreview: "Summarized 2 files",
        durationMs: 3200,
        round: 1,
      },
    });
    emit({ type: "chat.completed" });
  });

  await expect(agentsToggleBtn).toHaveText("Work");
  await expect(
    sidebar
      .getByTestId("agent-sidebar-card")
      .first()
      .getByTestId("agent-card-status"),
  ).toHaveText("Completed");

  const controlCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __agentsProbe: {
            controlCalls: { action: string; goalRunId: string }[];
          };
        }
      ).__agentsProbe.controlCalls,
  );
  expect(controlCalls).toEqual([
    { action: "pause", goalRunId: "goal-agents-1" },
    { action: "resume", goalRunId: "goal-agents-1" },
  ]);
});
