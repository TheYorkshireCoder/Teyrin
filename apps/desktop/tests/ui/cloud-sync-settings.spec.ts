import { expect, test } from "@playwright/test";

function mockCloudSyncTeyrin(initialHasPaidPlan: boolean) {
  const hasPaidPlan = initialHasPaidPlan;
  let enabled = false;
  let syncDeletions = true;
  let syncProviderKeys = false;
  let syncedProviderKeyIds: string[] = [];
  let lastAutoBackupAt: string | undefined;
  let lastSyncedAt: string | undefined;
  let backups: {
    createdAt: string;
    expiresAt: string;
    kind?: "automatic" | "manual";
    label: string;
    recordCount: number;
    snapshotId: string;
  }[] = [];
  let devices = [
    {
      deviceId: "dev_mac",
      isCurrentDevice: true,
      lastSeenAt: "2026-12-27T09:00:00.000Z",
      name: "Office Mac",
      platform: "macos",
      revoked: false,
    },
    {
      deviceId: "dev_pc",
      isCurrentDevice: false,
      lastSeenAt: "2026-12-27T08:45:00.000Z",
      name: "Home Windows PC",
      platform: "windows",
      revoked: false,
    },
  ];

  const makeStatus = () => ({
    available: true,
    canDeleteCloudData: true,
    cursor: enabled ? 12 : 0,
    deviceId: hasPaidPlan ? "dev_mac" : undefined,
    deviceName: "Office Mac",
    enabled,
    hasPaidPlan,
    lastAutoBackupAt,
    lastSyncedAt,
    localCounts: {
      conversations: 5,
      localOnlyExcluded: 1,
      projects: 2,
      skills: 1,
    },
    planId: hasPaidPlan ? "cloud_sync" : undefined,
    planName: hasPaidPlan ? "Cloud Sync" : undefined,
    schemaVersion: 1,
    serviceUrl: "https://sync.teyrin.app",
    skippedItems: [],
    syncDeletions,
    syncProviderKeys,
    syncedProviderKeyIds,
    syncing: false,
  });

  Object.defineProperty(window, "teyrin", {
    configurable: true,
    value: {
      approvals: {
        clearSessionRules: async () => [],
        list: async () => [],
        onChanged: () => () => undefined,
        sessionRules: async () => [],
      },
      chatLimits: {
        get: async () => ({
          ceilings: {
            maxEstimatedCostUsdCents: 2500,
            maxModelRounds: 150,
            maxToolCalls: 250,
            maxToolCallsPerRound: 25,
          },
          maxEstimatedCostUsdCents: 250,
          maxModelRounds: 25,
          maxToolCalls: 40,
          maxToolCallsPerRound: 8,
        }),
        set: async () => ({}),
      },
      cloudSync: {
        connectExisting: async () => {
          enabled = true;
          lastSyncedAt = "2026-12-27T09:02:00.000Z";
          return {
            status: makeStatus(),
            syncResult: {
              conflicts: 0,
              pulled: 4,
              pushed: 1,
              skipped: [],
              status: makeStatus(),
            },
          };
        },
        createBackup: async (input?: { label?: string }) => {
          const snap = {
            createdAt: "2026-12-27T09:05:00.000Z",
            expiresAt: "2027-01-26T09:05:00.000Z",
            kind: "manual" as const,
            label: input?.label || "Manual backup",
            recordCount: 8,
            snapshotId: `snap_${backups.length + 1}`,
          };
          backups = [snap, ...backups];
          return snap;
        },
        deleteBackup: async (input: { snapshotId: string }) => {
          backups = backups.filter((b) => b.snapshotId !== input.snapshotId);
          return { deleted: true, snapshotId: input.snapshotId };
        },
        deleteCloudData: async () => {
          enabled = false;
          lastSyncedAt = undefined;
          backups = [];
          return makeStatus();
        },
        disable: async () => {
          enabled = false;
          return makeStatus();
        },
        listBackups: async () => backups,
        listDevices: async () => devices,
        onUpdated: () => () => undefined,
        removeSyncedProviderKeys: async () => {
          syncProviderKeys = false;
          syncedProviderKeyIds = [];
          return makeStatus();
        },
        restoreBackup: async () => ({
          conflicts: 0,
          restoredConversations: 5,
          restoredProjects: 2,
          restoredSkills: 1,
        }),
        revealKey: async () => ({
          recoveryKey: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567",
        }),
        revokeDevice: async (input: { deviceId: string }) => {
          devices = devices.map((d) =>
            d.deviceId === input.deviceId ? { ...d, revoked: true } : d,
          );
          return devices;
        },
        setSyncDeletions: async (input: { enabled: boolean }) => {
          syncDeletions = input.enabled;
          return makeStatus();
        },
        setSyncProviderKeys: async (input: { enabled: boolean }) => {
          syncProviderKeys = input.enabled;
          syncedProviderKeyIds = input.enabled ? ["anthropic", "mistral"] : [];
          return makeStatus();
        },
        setupNew: async () => {
          enabled = true;
          lastSyncedAt = "2026-12-27T09:00:00.000Z";
          lastAutoBackupAt = "2026-12-27T09:00:00.000Z";
          return {
            recoveryKey: "TEYRIN-SYNC-ABCDEF01-23456789-ABCDEF01-23456789-A1B2",
            status: makeStatus(),
            syncResult: {
              conflicts: 0,
              pulled: 0,
              pushed: 8,
              skipped: [],
              status: makeStatus(),
            },
          };
        },
        status: async () => makeStatus(),
        syncNow: async () => {
          lastSyncedAt = "2026-12-27T09:03:00.000Z";
          return {
            conflicts: 0,
            pulled: 1,
            pushed: 2,
            skipped: [],
            status: makeStatus(),
          };
        },
      },
      conversations: {
        get: async () => null,
        list: async () => [],
        listSummaries: async () => [],
      },
      memory: { getState: async () => ({ items: [], pendingReview: [] }) },
      projects: {
        getCatalogue: async () => ({
          projects: [],
          revision: 1,
        }),
      },
      provider: {
        getState: async () => ({
          configured: true,
          endpoint: "https://api.openai.com/v1",
          model: "gpt-5",
          profiles: [],
          provider: "OpenAI",
          researchConfigured: false,
        }),
      },
      skills: { list: async () => [] },
      subscription: {
        plans: async () => ({
          freeModels: ["nemotron-3.5-lightning-free"],
          freeModelsAvailable: true,
          plans: [
            {
              computersPerSeat: 3,
              id: "cloud_sync",
              intervals: ["monthly"],
              maxSeats: 1,
              models: [],
              name: "Cloud Sync",
              summary: "Encrypted sync and 30-day backups.",
            },
            {
              computersPerSeat: 3,
              id: "professional",
              intervals: ["monthly"],
              maxSeats: 1,
              models: [],
              name: "Plus",
              summary: "Included AI + encrypted sync.",
            },
            {
              computersPerSeat: 5,
              id: "pro",
              intervals: ["monthly"],
              maxSeats: 1,
              models: [],
              name: "Pro",
              summary: "Larger AI allowance + encrypted sync.",
            },
          ],
          topUpAvailable: true,
        }),
        status: async () => ({
          available: true,
          paidThrough: hasPaidPlan ? Date.now() + 30 * 86_400_000 : undefined,
          planId: hasPaidPlan ? "cloud_sync" : "personal",
          planName: hasPaidPlan ? "Cloud Sync" : "Personal",
          schemaVersion: 1,
          state: hasPaidPlan ? "active" : "none",
        }),
      },
      workspaces: {
        getCatalogue: async () => ({
          activeWorkspaceId: "ws_1",
          revision: 1,
          workspaceEpoch: 1,
          workspaces: [{ id: "ws_1", name: "Personal" }],
        }),
      },
    },
  });
}

test("Cloud Sync Settings UI: free user is guided to Plans & Usage showing Cloud Sync £7/mo", async ({
  page,
}) => {
  await page.addInitScript(mockCloudSyncTeyrin, false);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Backup & Data" }).click();

  await expect(page.getByTestId("cloud-sync-card")).toBeVisible();
  await expect(page.getByTestId("cloud-sync-status-pill")).toHaveText(
    "Plan required",
  );
  // Finding #7: Former subscriber can still delete online cloud data after plan ends.
  await expect(page.getByTestId("cloud-sync-delete-cloud")).toBeVisible();
  await page.getByTestId("cloud-sync-open-plans").click();
  await expect(page.getByTestId("plan-tiers-grid")).toBeVisible();
  await expect(page.locator('[data-plan-card="cloud_sync"]')).toContainText(
    "£7 / month",
  );
  await expect(page.locator('[data-plan-card="cloud_sync"]')).toContainText(
    "Use your own AI",
  );
  await expect(page.locator('[data-plan-card="professional"]')).toContainText(
    "AI included",
  );
  await expect(page.locator('[data-plan-card="pro"]')).toContainText(
    "More AI & 1-year history",
  );
  await expect(page.getByTestId("plan-tiers-grid")).not.toContainText("E2EE");
});

test("Cloud Sync Settings UI: paid user sets up vault, views recovery key, syncs, backs up, restores, revokes device, and deletes cloud data", async ({
  page,
}) => {
  await page.addInitScript(mockCloudSyncTeyrin, true);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Backup & Data" }).click();

  await expect(page.getByTestId("cloud-sync-status-pill")).toHaveText("Off");
  await expect(page.getByTestId("cloud-sync-scope-checklist")).toContainText(
    "Included in sync & backups",
  );
  await expect(page.getByTestId("cloud-sync-scope-checklist")).toContainText(
    "Stays on this computer only",
  );

  // 1. Create new sync vault -> recovery key box appears & status turns On!
  await page.getByTestId("cloud-sync-setup-new").click();
  await expect(page.getByTestId("cloud-sync-status-pill")).toHaveText("On");
  await expect(page.getByTestId("cloud-sync-recovery-key-value")).toContainText(
    "TEYRIN-SYNC-ABCDEF01",
  );
  await expect(page.getByTestId("cloud-sync-card")).toContainText(
    "Local-only chat stays strictly on this computer",
  );
  await expect(page.getByTestId("cloud-sync-deletions-toggle")).toBeChecked();
  // Opt-in Encrypted API Key Sync starts strictly OFF by default.
  await expect(
    page.getByTestId("cloud-sync-provider-keys-toggle"),
  ).not.toBeChecked();
  await page.getByTestId("cloud-sync-provider-keys-toggle").check();
  await expect(
    page.getByTestId("cloud-sync-provider-keys-toggle"),
  ).toBeChecked();
  await expect(page.getByTestId("cloud-sync-key-pill-mistral")).toHaveText(
    "mistral",
  );
  await page.getByTestId("cloud-sync-remove-keys").click();
  await expect(
    page.getByTestId("cloud-sync-provider-keys-toggle"),
  ).not.toBeChecked();

  // 2. Sync now
  await page.getByTestId("cloud-sync-sync-now").click();
  await expect(page.getByTestId("cloud-sync-card")).toContainText(
    "Sync complete — uploaded 2, pulled 1",
  );

  // 3. Create encrypted cloud backups — including one named with the automatic
  // prefix (Review 0.10.19 P1: must stay Manual with its Delete button!).
  await page
    .getByLabel("Cloud backup label")
    .fill("Automatic daily backup before travel");
  await page.getByTestId("cloud-sync-create-backup").click();
  await expect(page.getByTestId("cloud-sync-backups")).toContainText(
    "Automatic daily backup before travel",
  );
  await expect(page.getByTestId("cloud-sync-backups")).toContainText("Manual");
  await expect(
    page.getByTestId("cloud-sync-delete-backup").first(),
  ).toBeVisible();
  await page.getByTestId("cloud-sync-delete-backup").first().click();
  await expect(page.getByTestId("cloud-sync-card")).toContainText(
    'Deleted cloud backup "Automatic daily backup before travel"',
  );

  await page.getByLabel("Cloud backup label").fill("Before travel");
  await page.getByTestId("cloud-sync-create-backup").click();
  await expect(page.getByTestId("cloud-sync-backups")).toContainText(
    "Before travel",
  );
  await page.getByTestId("cloud-sync-restore-backup").first().click();
  await expect(page.getByTestId("cloud-sync-card")).toContainText(
    'Restored "Before travel"',
  );

  // 4. Connected computers list & revoke second computer
  await expect(page.getByTestId("cloud-sync-devices")).toContainText(
    "Home Windows PC",
  );
  await page.getByTestId("cloud-sync-revoke-device").first().click();
  await expect(page.getByTestId("cloud-sync-devices")).toContainText("Revoked");

  // 5. Delete all synced cloud data resets to Off cleanly
  await page.getByTestId("cloud-sync-delete-cloud").click();
  await expect(page.getByTestId("cloud-sync-status-pill")).toHaveText("Off");
});
