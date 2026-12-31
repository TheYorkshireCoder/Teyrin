import { expect, test } from "@playwright/test";

test("Unified Calm Home, starter actions, Context & Privacy Anchor Strip, and Main Auto forwarding", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const startCalls: Array<Record<string, unknown>> = [];
    const folderOpenCalls: Array<string | null> = [];
    let activeWorkspaceId: string | undefined;
    const workspace = {
      id: "ws-unified-1",
      name: "Teyrin Workspace",
      mode: "direct",
      baseBranch: "main",
      checkpoints: [],
      source: {
        kind: "folder",
        hostPath: "/tmp/teyrin-workspace",
        label: "Teyrin Workspace",
      },
    };
    let onCodeChanged: (() => void) | undefined;

    (window as unknown as Record<string, unknown>).__unifiedProbe = {
      startCalls,
      folderOpenCalls,
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          start: async (
            input: Record<string, unknown>,
            onEvent: (event: unknown) => void,
          ) => {
            startCalls.push(input);
            const id = String(startCalls.length);
            const identity = {
              attemptId: `att-u-${id}`,
              conversationId: `conv-u-${id}`,
              requestId: `req-u-${id}`,
              runId: `run-u-${id}`,
              streamId: `str-u-${id}`,
              taskId: `task-u-${id}`,
            };
            onEvent({ accepted: true, ...identity });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.started",
                routeDecision: {
                  version: "task-route-v1",
                  resolvedMode: "ask",
                  topology: "direct",
                  domain: "general",
                  stage: "deterministic",
                  confidence: 0.92,
                  readOnlyCeiling: true,
                  decomposabilityScore: 0.1,
                  reason: "Simple read-only question answered directly.",
                  walletHint: "local",
                },
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.delta",
                content: "Here is a direct local answer.",
              },
            });
            onEvent({
              ...identity,
              chatEvent: {
                type: "chat.completed",
                routeDecision: {
                  version: "task-route-v1",
                  resolvedMode: "ask",
                  topology: "direct",
                  domain: "general",
                  stage: "deterministic",
                  confidence: 0.92,
                  readOnlyCeiling: true,
                  decomposabilityScore: 0.1,
                  reason: "Simple read-only question answered directly.",
                  walletHint: "local",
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
        code: {
          state: async () => ({
            activeWorkspaceId,
            workspaces: activeWorkspaceId ? [workspace] : [],
          }),
          onChanged: (listener: () => void) => {
            onCodeChanged = listener;
            return () => undefined;
          },
          openFolder: async (projectId: string | null) => {
            folderOpenCalls.push(projectId);
            activeWorkspaceId = workspace.id;
            onCodeChanged?.();
            return workspace;
          },
        },
      },
    });
  });

  await page.goto("/");

  // Calm unified welcome screen without distracting top strips when idle
  await expect(
    page.getByRole("heading", { name: "What are we working on?" }),
  ).toBeVisible();
  await expect(page.getByText("Ask anything. Build anything.")).toBeVisible();
  await expect(page.getByTestId("home-attention-strip")).toHaveCount(0);

  // Four to start with; the rest are one press away.
  await expect(page.locator("[data-starter-id]")).toHaveCount(4);
  await page.getByRole("button", { name: "More ideas" }).click();
  await expect(page.getByRole("button", { name: "More ideas" })).toHaveCount(0);

  for (const label of [
    "Build software",
    "Research a topic",
    "Create a file",
    "Check a document",
    "Plan my week",
    "Compare three quotes",
    "Open a project",
  ]) {
    await expect(page.getByRole("button", { name: label })).toBeVisible();
  }

  const input = page.getByLabel("Message Teyrin");
  await page.getByRole("button", { name: "Compare three quotes" }).click();
  await expect(page.getByTestId("offline-quote-example")).toBeVisible();
  await page.getByTestId("offline-example-close").click();
  await expect(page.getByTestId("offline-quote-example")).toHaveCount(0);
  await page.getByRole("button", { name: "Research a topic" }).click();
  await expect(input).toHaveValue(
    "Research this topic thoroughly and compare the best options",
  );

  // Open a project triggers folder selection; Cloud allowed and Read only stay hidden on normal defaults
  const anchor = page.getByTestId("composer-context-anchor");
  await expect(anchor.getByTestId("composer-anchor-folder")).toContainText(
    "Add folder",
  );
  await expect(anchor.getByTestId("composer-anchor-privacy")).toHaveCount(0);
  await expect(anchor.getByTestId("composer-anchor-mode")).toHaveCount(0);

  await page.getByRole("button", { name: "Open a project" }).click();
  await expect(anchor.getByTestId("composer-anchor-folder")).toContainText(
    "Teyrin Workspace",
  );

  // Turn on Local only and Read only inside the + menu -> restriction badges appear on the chat bar
  await page.getByTestId("composer-tools-btn").click();
  await page.getByLabel("Privacy level").selectOption("restricted");
  await page.getByTestId("composer-tools-readonly-toggle").click();
  await page.getByTestId("composer-tools-btn").click();
  await expect(anchor.getByTestId("composer-anchor-privacy")).toContainText(
    "Local only",
  );
  await expect(anchor.getByTestId("composer-anchor-mode")).toContainText(
    "Read only",
  );

  // Clicking the Read only badge clears it back to Auto and hides the badge again
  await anchor.getByTestId("composer-anchor-mode").click();
  await expect(page.locator('[data-active-mode="auto"]')).toBeVisible();
  await expect(anchor.getByTestId("composer-anchor-mode")).toHaveCount(0);
  await expect(anchor.getByTestId("composer-anchor-privacy")).toContainText(
    "Local only",
  );

  await input.fill("Please make a plan to update the README.");
  await expect(page.locator('[data-active-mode="auto"]')).toHaveText(
    "Auto · Plan",
  );
  await page.getByRole("button", { name: "Send message" }).click();

  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          __unifiedProbe: {
            startCalls: Array<Record<string, unknown>>;
            folderOpenCalls: Array<string | null>;
          };
        }
      ).__unifiedProbe,
  );
  expect(probe.folderOpenCalls).toEqual([null]);
  expect(probe.startCalls[0]).toMatchObject({
    chatMode: "auto",
    sensitivity: "restricted",
    prompt: "Please make a plan to update the README.",
  });

  // Route & Trust Pill reflects local private direct decision and expands disclosure with Try deeper + Switch to team
  const trustPill = page.getByTestId("route-trust-pill").first();
  await expect(trustPill).toBeVisible();
  await expect(trustPill).toHaveAttribute("data-route-kind", "Local · Private");

  await trustPill.click();
  const popover = page.getByTestId("route-trust-popover");
  await expect(popover).toBeVisible();
  await expect(popover).toContainText(
    "Simple read-only question answered directly.",
  );

  await popover.getByTestId("route-trust-deeper-btn").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __unifiedProbe: {
                startCalls: Array<Record<string, unknown>>;
              };
            }
          ).__unifiedProbe.startCalls.length,
      ),
    )
    .toBe(2);

  await page.getByTestId("route-trust-pill").last().click();
  await page.getByTestId("route-trust-team-btn").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __unifiedProbe: {
                startCalls: Array<Record<string, unknown>>;
              };
            }
          ).__unifiedProbe.startCalls.at(-1)?.chatMode,
      ),
    )
    .toBe("orchestrate");
});

test("Active non-Git orchestration supports Send note to team, GBP currency, domain-neutral labels, Mission Control jump, and auto-collapse on completion", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const steerCalls: Array<{ workPackageId: string; note: string }> = [];
    let emitEvent: ((ev: unknown) => void) | undefined;
    let activeIdentity: Record<string, string> | undefined;

    (window as unknown as Record<string, unknown>).__teamProbe = {
      steerCalls,
    };
    (window as unknown as Record<string, unknown>).__emitTeam = (
      chatEvent: unknown,
    ) => {
      if (!emitEvent || !activeIdentity) return;
      emitEvent({ ...activeIdentity, chatEvent });
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        models: {
          getWorkforcePolicy: async () => ({
            version: 1,
            maxTaskBudgetUsd: 4.0,
            autoEscalate: true,
            parallelExecution: true,
            autoStartSmallPlanUsd: 0.25,
            currencyDisplay: "GBP",
          }),
        },
        chat: {
          listConversations: async () => [],
          getConversation: async () => undefined,
          start: async (_input: unknown, onEvent: (ev: unknown) => void) => {
            emitEvent = onEvent;
            activeIdentity = {
              attemptId: "att-team-1",
              conversationId: "conv-team-1",
              requestId: "req-team-1",
              runId: "run-team-1",
              streamId: "str-team-1",
              taskId: "task-team-1",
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
          listGoalRuns: async () => [
            {
              goalRunId: "bg-goal-1",
              conversationId: "conv-bg-other",
              status: "running",
            },
          ],
          getMissionControlSnapshot: async () => ({
            campaigns: [],
            updatedAt: new Date().toISOString(),
          }),
          steer: async (input: { workPackageId: string; note: string }) => {
            steerCalls.push(input);
            return {
              queued: true,
              workPackageId: input.workPackageId,
              queueLength: steerCalls.length,
            };
          },
        },
      },
    });
  });

  await page.goto("/");

  // Whisper-quiet attention strip appears when a background run exists
  const attentionStrip = page.getByTestId("home-attention-strip");
  await expect(attentionStrip).toBeVisible();
  await expect(attentionStrip).toContainText("1 background task running");

  await page
    .getByLabel("Message Teyrin")
    .fill("Research competitor pricing across 3 vendors");
  await page.getByRole("button", { name: "Send message" }).click();

  await page.evaluate(() => {
    const emit = (window as unknown as { __emitTeam: (ev: unknown) => void })
      .__emitTeam;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-research-1",
        status: "implementing",
        currentStage: "implementing",
        domain: "research",
        goal: "Research competitor pricing across 3 vendors",
        localAttempts: 0,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.42,
        maxSpendUsd: 4.0,
        elapsedMs: 95_000,
        reviewerModelLabel: "Claude Sonnet 4",
        goalSteps: [
          {
            id: "r1",
            title: "Analyse vendor A",
            status: "running",
            workerRole: "research",
          },
          {
            id: "r2",
            title: "Verify pricing tables",
            status: "pending",
            workerRole: "verifier",
          },
        ],
      },
    });
  });

  const card = page.getByTestId("orchestration-card").first();
  await expect(card).toBeVisible();

  // Domain-neutral pipeline rail labels and zero fake percentage progress bars
  const rail = card.getByTestId("orchestration-rail");
  await expect(rail).toContainText("Planner");
  await expect(rail).toContainText("Researcher");
  await expect(rail).toContainText("Independent Checker");
  await expect(rail).toContainText("Deliver");
  await expect(card.locator("progress")).toHaveCount(0);

  // GBP currency display from WorkforcePolicy & reviewer pill
  await expect(card.getByTestId("orchestration-resource-footer")).toContainText(
    "£0.42 / £4.00",
  );
  await expect(card.getByTestId("orchestration-reviewer-pill")).toContainText(
    "Checker: Claude Sonnet 4",
  );

  // Send note to team via Composer while streaming
  const steerInput = page.getByLabel("Message Teyrin");
  await steerInput.fill("Include annual billing discounts");
  await page.getByTestId("composer-steer-team-btn").click();

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __teamProbe: {
                steerCalls: Array<{ workPackageId: string; note: string }>;
              };
            }
          ).__teamProbe.steerCalls,
      ),
    )
    .toEqual([
      {
        workPackageId: "wp-research-1",
        note: "Include annual billing discounts",
      },
    ]);

  // Steering acknowledgement + completion auto-collapse into calm 1-line verified receipt
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitTeam: (ev: unknown) => void })
      .__emitTeam;
    emit({
      type: "orchestration.updated",
      orchestration: {
        workPackageId: "wp-research-1",
        status: "implementing",
        currentStage: "implementing",
        domain: "research",
        goal: "Research competitor pricing across 3 vendors",
        localAttempts: 0,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.42,
        maxSpendUsd: 4.0,
        steeringCount: 1,
        lastSteeringNote: "Include annual billing discounts",
      },
    });
  });

  await expect(card.getByTestId("orchestration-steering-ack")).toContainText(
    "Note received (1)",
  );
  await expect(card.getByTestId("orchestration-steering-ack")).toContainText(
    "Include annual billing discounts",
  );

  await page.evaluate(() => {
    const emit = (window as unknown as { __emitTeam: (ev: unknown) => void })
      .__emitTeam;
    emit({
      type: "chat.delta",
      content: "Verified comparison across all 3 vendors.",
    });
    emit({
      type: "chat.completed",
      routeDecision: {
        version: "task-route-v1",
        resolvedMode: "orchestrate",
        topology: "parallel_team",
        domain: "research",
        stage: "local_context",
        confidence: 0.88,
        readOnlyCeiling: true,
        decomposabilityScore: 0.85,
        reason: "Parallel research team with independent checker.",
        walletHint: "api",
      },
      orchestration: {
        workPackageId: "wp-research-1",
        status: "completed",
        currentStage: "completed",
        domain: "research",
        goal: "Research competitor pricing across 3 vendors",
        localAttempts: 0,
        maxLocalRepairAttempts: 2,
        cloudEscalated: false,
        spentUsd: 0.55,
        maxSpendUsd: 4.0,
        verificationPassed: true,
        verificationSummary: "All 3 vendor quotes verified.",
      },
    });
  });

  await expect(
    card.getByTestId("orchestration-collapse-toggle"),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("route-trust-pill").first()).toHaveText(
    "Team · Independently verified",
  );

  // The card leads to every team run
  await card.getByTestId("orchestration-mission-control-btn").click();
  await expect(page.getByTestId("mission-control-view")).toBeVisible();
});

test("text is the size the design says, and reduced motion removes the fades", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const measured = await page.evaluate(() => {
    const read = (selector: string) =>
      getComputedStyle(document.querySelector(selector)!);
    return {
      body: read("body").fontSize,
      composer: read(".composer-textarea").fontSize,
      navigation: read(".sidebar__nav-item").fontSize,
      fade: read(".sidebar__nav-item").transitionDuration,
    };
  });
  expect(measured.body).toBe("14px");
  expect(measured.composer).toBe("15px");
  expect(measured.navigation).toBe("13px");
  expect(
    measured.fade.split(",").every((part) => Number.parseFloat(part) === 0),
  ).toBe(true);
});
