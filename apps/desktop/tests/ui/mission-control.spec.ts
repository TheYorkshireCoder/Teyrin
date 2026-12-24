import { expect, test } from "@playwright/test";

test("Desktop Mission Control renders campaigns, interactive dependency graph, worker controls, diff preview, and exact-SHA merge approval", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const actions: Array<{ kind: string; payload: unknown }> = [];
    let goalListener: ((event: unknown) => void) | undefined;
    let buildProgressListener: ((event: unknown) => void) | undefined;
    let savedProfile: unknown;
    (window as unknown as Record<string, unknown>).__mcActions = actions;
    (window as unknown as Record<string, unknown>).__emitBuildProgress = (
      event: unknown,
    ) => buildProgressListener?.(event);
    (window as unknown as Record<string, unknown>).__savedProfile = () =>
      savedProfile;
    (window as unknown as Record<string, unknown>).__emitGoalChanged = (
      event: unknown,
    ) => goalListener?.(event);

    let snapshot = {
      resourcePressure: {
        pressureLevel: "warn",
        highSwap: true,
        heavyBuildActive: false,
        loadedModelId: "qwen3-coder:30b",
        maxLocalConcurrent: 1,
      },
      campaigns: [
        {
          goalRunId: "goal_ui_1",
          conversationId: "conv_mc_ui",
          projectId: "proj_alpha",
          title: "Refactor auth & parallel workers",
          status: "awaiting_merge_approval",
          activeConcurrency: 1,
          maxConcurrency: 3,
          spentUsd: 1.25,
          reservedUsd: 0.4,
          budgetUsd: 8.0,
          baseBranch: "main",
          baseHeadSha: "11112222333344445555",
          verifiedCommitSha: "a1b2c3d4e5f60718293a",
          worktreeBranch: "teyrin/goal_ui_1",
          verificationPassed: true,
          verificationSummary: "All 38 verification checks passed.",
          updatedAt: "2026-12-06T09:00:00.000Z",
          steps: [
            {
              stepId: "step_plan",
              title: "Protocol contracts",
              status: "completed",
              health: "healthy",
              workerRole: "architect",
              providerId: "anthropic",
              modelId: "claude-sonnet-4-5",
              engine: "opencode",
              dependencies: [],
              branch: "teyrin/goal_ui_1",
              commitSha: "abcdef123456",
              progressNote: "Updated companion protocol schemas",
            },
            {
              stepId: "step_worker",
              title: "Desktop Mission Control view",
              status: "running",
              health: "degraded",
              workerRole: "worker",
              providerId: "ollama",
              modelId: "qwen3-coder:30b",
              engine: "native",
              dependencies: ["step_plan"],
              branch: "teyrin/goal_ui_1",
              progressNote: "Rendering interactive dependency graph",
            },
            {
              stepId: "step_verify",
              title: "Verify build and tests",
              status: "paused",
              health: "stalled",
              workerRole: "verifier",
              providerId: "openai",
              modelId: "gpt-5.4",
              engine: "codex-cli",
              dependencies: ["step_worker"],
              pausedReason: "Waiting for worker step completion",
            },
          ],
        },
      ],
    };

    const buildReleaseMock = {
      snapshot: async () => ({
        activeBuildIds: [],
        builds: [],
        credentials: {
          appStoreConnect: { configured: false },
          googlePlay: { configured: false },
        },
        profiles: [
          {
            appIdentifiers: { androidApplicationId: "com.teyrin.desktop" },
            approvalRequirements: {
              production: true,
              submit: true,
              upload: true,
            },
            buildProfiles: [
              {
                artifactPatterns: ["apps/desktop/release/**/*.dmg"],
                environment: "local",
                estimatedCostUsdCents: 0,
                id: "macos-preview",
                kind: "preview",
                label: "macOS preview",
                platform: "macos",
                steps: ["corepack pnpm --filter @teyrin/desktop run pack:mac"],
                timeoutMs: 1800000,
              },
            ],
            contractVersion: "2026-12-06",
            createdAt: "2026-12-06T10:00:00.000Z",
            credentialReferences: [],
            destinations: [
              {
                displayName: "Local verification",
                id: "local",
                kind: "custom",
                platform: "macos",
              },
            ],
            expenditureLimits: {
              monthlyUsdCents: 0,
              perBuildUsdCents: 0,
              perReleaseUsdCents: 0,
            },
            platforms: ["macos"],
            preferredTracks: {},
            profileId: "profile_1",
            projectId: "project_1",
            projectName: "Teyrin",
            revision: 1,
            signingReferences: [],
            testCommands: [],
            updatedAt: "2026-12-06T10:00:00.000Z",
            versioningRules: {
              allowAutoIncrement: true,
              buildNumberSource: "git_count",
              strategy: "semver-npm",
              versionSource: "package_json",
            },
          },
        ],
        runs: [
          {
            attempt: 1,
            buildNumber: "591",
            commitSha: "a1b2c3d4e5f60718293a",
            destinationId: "local",
            history: [
              {
                at: "2026-12-06T10:00:00.000Z",
                evidence: {
                  detail: "Build verified locally. Nothing has been uploaded.",
                  source: "local",
                },
                stage: "verified",
              },
            ],
            platform: "macos",
            profileId: "profile_1",
            projectId: "project_1",
            runId: "run_1",
            stage: "verified",
            updatedAt: "2026-12-06T10:00:00.000Z",
            version: "0.0.0",
          },
        ],
        workspaces: [{ hostCapable: true, id: "ws_1", name: "Teyrin" }],
      }),
      onProgress: (listener: (event: unknown) => void) => {
        buildProgressListener = listener;
        return () => undefined;
      },
      saveProfile: async (profile: unknown) => {
        savedProfile = profile;
        return profile;
      },
      cancelBuild: async () => true,
      plan: async () => ({
        blockers: [],
        commands: [],
        environment: "local",
        estimatedCostUsdCents: 0,
        planId: "plan_1",
        platform: "macos",
        rationale: [],
        steps: [],
        artifactPatterns: [],
      }),
      startBuild: async () => ({
        artifacts: [],
        buildId: "build_1",
        commitSha: "a1b2c3d4e5f60718293a",
        detail: "Built",
        status: "succeeded",
        version: "0.0.0",
      }),
      createProfile: async () => ({}),
      createRelease: async () => ({}),
      prepareRelease: async () => ({}),
      publishRelease: async () => ({}),
      approveRelease: async () => ({}),
      pollRelease: async () => ({}),
      cancelRelease: async () => ({}),
      retryRelease: async () => ({}),
      listArtifacts: async () => [],
      downloadArtifact: async () => ({ status: "cancelled" }),
      deleteArtifact: async () => true,
      credentialStatus: async () => ({
        appStoreConnect: { configured: false },
        googlePlay: { configured: false },
      }),
      saveCredential: async () => ({}),
      removeCredential: async () => ({}),
      discover: async () => ({}),
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [],
          getConversation: async () => null,
        },
        localResources: {
          status: async () => ({
            pressureLevel: "warn",
            highSwap: true,
            heavyBuildActive: false,
            swapUsedMb: 2048,
            freeMemoryMb: 4096,
            totalMemoryMb: 32768,
            loadedModel: { modelId: "qwen3-coder:30b" },
          }),
        },
        orchestrate: {
          getMissionControlSnapshot: async () => snapshot,
          onGoalChanged: (listener: (event: unknown) => void) => {
            goalListener = listener;
            return () => undefined;
          },
          pauseParallelStep: async (input: unknown) => {
            actions.push({ kind: "pause", payload: input });
            return {};
          },
          resumeParallelStep: async (input: unknown) => {
            actions.push({ kind: "resume", payload: input });
            return {};
          },
          retryParallelStep: async (input: unknown) => {
            actions.push({ kind: "retry", payload: input });
            return {};
          },
          cancelParallelStep: async (input: unknown) => {
            actions.push({ kind: "cancel", payload: input });
            return {};
          },
          getGoalDiff: async (goalRunId: string) => ({
            goalRunId,
            baseHeadSha: "11112222333344445555",
            verifiedCommitSha: "a1b2c3d4e5f60718293a",
            files: [
              {
                path: "apps/desktop/src/main/companion-server.ts",
                status: "modified",
                additions: 42,
                deletions: 3,
              },
            ],
            diffText:
              "diff --git a/apps/desktop/src/main/companion-server.ts b/apps/desktop/src/main/companion-server.ts\n@@ -1,2 +1,3 @@\n-oldLine()\n+newMissionControlLine()",
            truncated: false,
          }),
          mergeVerifiedGoal: async (goalRunId: string) => {
            actions.push({ kind: "merge", payload: goalRunId });
            snapshot = {
              ...snapshot,
              campaigns: [
                {
                  ...snapshot.campaigns[0]!,
                  status: "completed",
                },
              ],
            };
            return snapshot.campaigns[0];
          },
        },
        buildRelease: buildReleaseMock,
      },
    });
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "New chat" })).toBeVisible();

  // Team runs open from the search, which still knows the old name.
  await page.keyboard.press("Control+k");
  const paletteInput = page.getByLabel(
    "Search commands, chats, projects, and models",
  );
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("mission control");
  await page.getByRole("option", { name: /Team runs/u }).click();
  await expect(page.getByTestId("mission-control-view")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Team runs" })).toBeVisible();

  // Verify live resource pressure strip.
  const strip = page.getByTestId("mission-control-resource-strip");
  await expect(strip).toContainText("warn");
  await expect(strip).toContainText("High swap");
  await expect(strip).toContainText("qwen3-coder:30b");
  await expect(strip).toContainText("1 max concurrent");

  // Verify dependency graph nodes and directed SVG edges.
  const graph = page.getByTestId("mc-dependency-graph");
  await expect(graph.locator("path.mission-control__dag-edge")).toHaveCount(2);

  // Click running worker node -> inspect diagnostics -> trigger Pause & Cancel.
  await page.getByTestId("mc-dag-node-step_worker").click();
  const inspector = page.getByTestId("mc-step-inspector");
  await expect(inspector).toContainText(
    "Rendering interactive dependency graph",
  );
  await expect(inspector).toContainText("ollama / qwen3-coder:30b");
  await page.getByTestId("mc-step-pause-btn").click();

  // Click paused verifier node -> inspect pausedReason -> trigger Resume & Retry.
  await page.getByTestId("mc-dag-node-step_verify").click();
  await expect(inspector).toContainText("Waiting for worker step completion");
  await expect(inspector).toContainText("codex-cli");
  await page.getByTestId("mc-step-resume-btn").click();
  await page.getByTestId("mc-step-retry-btn").click();

  // Inspect Git diff preview.
  await page.getByTestId("mc-inspect-diff-btn").click();
  await expect(page.getByTestId("mc-diff-files")).toContainText(
    "apps/desktop/src/main/companion-server.ts",
  );
  await expect(page.getByTestId("mc-diff-files")).toContainText("+42");
  await expect(page.getByTestId("mc-diff-preview")).toContainText(
    "+newMissionControlLine()",
  );

  // Verify exact-SHA merge approval bar and trigger Approve merge.
  const mergeBar = page.getByTestId("mc-merge-approval-bar");
  await expect(mergeBar).toContainText("a1b2c3d4e5f60718293a");
  await page.getByTestId("mc-approve-merge-btn").click();
  await expect(page.getByTestId("mc-merge-approval-bar")).toHaveCount(0);

  // Builds & releases panel: select the profile, open the editor and save.
  await expect(page.getByTestId("build-release-panel")).toBeVisible();
  await page.getByLabel("Release profile").selectOption("profile_1");
  await page.getByRole("button", { name: "Edit profile" }).click();
  await expect(page.getByTestId("profile-editor")).toBeVisible();
  await page.getByLabel("Project name").fill("Teyrin acceptance");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const read = (window as unknown as Record<string, unknown>)
          .__savedProfile as (() => unknown) | undefined;
        return (read?.() as { projectName?: string } | undefined)?.projectName;
      }),
    )
    .toBe("Teyrin acceptance");

  // Live build progress and Stop.
  await page.evaluate(() => {
    const emit = (window as unknown as Record<string, unknown>)
      .__emitBuildProgress as ((event: unknown) => void) | undefined;
    emit?.({
      buildId: "build_1",
      kind: "preview",
      planId: "plan_1",
      platform: "macos",
      steps: ["corepack pnpm --filter @teyrin/desktop run pack:mac"],
      type: "build.started",
    });
    emit?.({
      buildId: "build_1",
      command: "corepack pnpm --filter @teyrin/desktop run pack:mac",
      index: 0,
      label: "macOS preview",
      status: "running",
      type: "build.step",
    });
  });
  await expect(page.getByTestId("build-progress")).toContainText(
    "1. macOS preview",
  );
  await page.getByRole("button", { name: "Stop build" }).click();

  const recorded = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__mcActions,
  );
  expect(recorded).toEqual([
    {
      kind: "pause",
      payload: {
        goalRunId: "goal_ui_1",
        stepId: "step_worker",
        reason: "Paused by the owner.",
      },
    },
    {
      kind: "resume",
      payload: { goalRunId: "goal_ui_1", stepId: "step_verify" },
    },
    {
      kind: "retry",
      payload: { goalRunId: "goal_ui_1", stepId: "step_verify" },
    },
    { kind: "merge", payload: "goal_ui_1" },
  ]);
});
