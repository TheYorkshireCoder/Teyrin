import type { CompanionComputerCloudStatusV1 } from "@teyrin/companion-protocol" with {
  "resolution-mode": "import",
};
import { app, powerMonitor, safeStorage } from "electron";
import { join } from "node:path";

import {
  broughtHereV1,
  connectionDigestV1,
  isFromElsewhereV1,
} from "./carried-connections.js";
import {
  clampCloudBriefingRunsLimit,
  deleteCloudBriefing,
  listCloudBriefingRuns,
  listCloudBriefings,
  normalizeCloudBriefingId,
  runCloudBriefingNow,
  saveCloudBriefing,
  validateCloudBriefingSaveInput,
} from "./cloud-briefings-client.js";
import {
  CloudConnectorNotFoundError,
  isGoogleCloudConnectorsEnabled,
  isValidCloudConnectorProviderKind,
  listPromotedCloudConnectors,
  normalizeCloudConnectorId,
  promoteConnectorToCloud,
  revokeCloudConnector,
  type CloudConnectorOAuthBundleV1,
  type CloudConnectorProviderKindV1,
  type PromotedCloudConnectorViewV1,
} from "./connected-services.js";
import { registerDesktopCloudTokenAuthorityProvider } from "./cloud-connector-token-vault.js";
import { startPlanV1, type StartPlanOptionsV1 } from "./cloud-plan.js";
import {
  applySyncedProject,
  arrangeSyncedProjects,
} from "./cloud-sync-projects.js";
import {
  CloudSyncRuntime,
  readSyncChannel,
  skillRecordToSaveInput,
  type CloudSyncDataBridgeV1,
  type CloudSyncProjectRecordV1,
  type CloudSyncSkillRecordV1,
} from "./cloud-sync-runtime.js";
import { CloudSyncWatchV1 } from "./cloud-sync-watch.js";
import {
  connectedDeveloperProvidersV1,
  ConnectionSharingV1,
  shareableConnectionsV1,
  type ShareableConnectionV1,
} from "./connection-sharing.js";
import { getConnectorDirectory } from "./connector-directory.js";
import {
  createCarriedConnections,
  ownConnectionsV1,
  type ConnectedAppsV1,
} from "./desktop-carried-connections.js";
import type { MainIpcContext } from "./main-context.js";
import { openPasskeys, openSubscription } from "./main-ipc-subscription.js";

const AUTO_SYNC_STARTUP_DELAY_MS = 15_000;
const AUTO_SYNC_INTERVAL_MS = 3 * 60_000;
const WATCH_TICK_MS = 5_000;

let sharedCloudSyncLoading: Promise<CloudSyncRuntime> | undefined;
let sharedCloudSyncNotify: (() => void) | undefined;
let sharedConnectionSharing: ConnectionSharingV1 | undefined;

let sharedCarriedCatchUp: (() => Promise<void>) | undefined;

/** The phone first, because other computers borrow the sign-ins it uses. */
async function catchUpSharingAndCarrying(): Promise<void> {
  await sharedConnectionSharing?.catchUp();
  await sharedCarriedCatchUp?.();
}

/** Which connections the phone may use while this computer is off. */
export function getConnectionSharing(): ConnectionSharingV1 | undefined {
  return sharedConnectionSharing;
}

/**
 * Brings the phone's connections up to date after a change here, without
 * keeping anyone waiting on a slow network.
 */
export async function catchUpConnectionSharing(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    catchUpSharingAndCarrying().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2_500);
    }),
  ]);
  clearTimeout(timer);
}

/** Something was disconnected here, so its copy in Teyrin Cloud goes too. */
export async function dropCloudCopy(id: string): Promise<void> {
  await sharedConnectionSharing?.disconnected(id).catch(() => undefined);
}

/** Returns the active Cloud Sync runtime once IPC has registered it. */
export function getCloudSyncRuntime(): Promise<CloudSyncRuntime> | undefined {
  return sharedCloudSyncLoading;
}

/** The plan and sync summary that the phone and this window show. */
export async function readComputerCloudStatus(): Promise<CompanionComputerCloudStatusV1> {
  try {
    const paid = await (await openSubscription()).paidLicence();
    const runtime = await sharedCloudSyncLoading;
    const syncEnabled = (await runtime?.isCloudSyncEnabled()) ?? false;
    return {
      hasPaidPlan: Boolean(paid),
      ...(paid ? { planId: paid.planId, planName: paid.planName } : {}),
      ...(paid && syncEnabled && (await runtime?.hasAgreedToPlan())
        ? { phonesLinkThemselves: true }
        : {}),
      syncEnabled,
    };
  } catch {
    return { hasPaidPlan: false, syncEnabled: false };
  }
}

/** Tells this window and any connected phone that the plan or sync changed. */
export async function publishComputerCloudStatus(
  getCompanionServer: MainIpcContext["getCompanionServer"],
  getPrimaryWindow: MainIpcContext["getPrimaryWindow"],
): Promise<void> {
  try {
    const win = getPrimaryWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("teyrin:cloud-sync:updated", {
        updatedAt: new Date().toISOString(),
      });
    }
    getCompanionServer()?.publishCloudStatusChanged(
      await readComputerCloudStatus(),
    );
  } catch {
    // Non-fatal notification.
  }
}

/**
 * Starts everything the plan covers, so there is nothing to set up after
 * subscribing. Safe to call again: it only does what is still to be done.
 */
export async function startCloudPlan(
  options: StartPlanOptionsV1 = {},
): Promise<void> {
  if (!sharedCloudSyncLoading) return;
  try {
    await startPlanV1(await sharedCloudSyncLoading, options);
  } finally {
    sharedCloudSyncNotify?.();
  }
  void catchUpSharingAndCarrying().catch(() => undefined);
}

/**
 * Best-effort, non-blocking zero-content mobile push wake ping (`POST /v1/push/notify`).
 * Strictly sends ONLY `{ kind, targetId }` when Cloud Sync is enabled and the
 * user has not disabled phone wake alerts in Settings. Never throws or blocks.
 */
export function notifyMobilePushWakeBestEffort(
  kind: "approval_needed" | "task_finished",
  targetId?: string,
): void {
  const loading = sharedCloudSyncLoading;
  if (!loading) return;
  void loading
    .then((runtime) => runtime.notifyMobileWake(kind, targetId))
    .catch(() => undefined);
}

export function registerCloudSyncIpc(ctx: MainIpcContext): void {
  const {
    getCompanionServer,
    getDeveloperRuntime,
    getFounderRuntime,
    getMicrosoftRuntime,
    getPrimaryWindow,
    getWorkspaceRuntime,
    openSecureKeyEntry,
    requireNativeConfirmation,
    requireSkillsStudio,
    secureHandle,
  } = ctx;

  const apps: ConnectedAppsV1 = {
    developer: getDeveloperRuntime,
    directory: getConnectorDirectory,
    mcp: () => getFounderRuntime()?.mcpAppsForOtherComputers(),
    microsoft: getMicrosoftRuntime,
  };

  const dataBridge: CloudSyncDataBridgeV1 = {
    applyConversation(record, options) {
      const runtime = getFounderRuntime();
      if (!runtime) {
        return { action: "unchanged", conversationId: record.id };
      }
      return runtime.applyCloudSyncConversation(record, options);
    },

    applyMemory(record, options) {
      const runtime = getFounderRuntime();
      if (!runtime) {
        return { action: "unchanged", changed: false, slot: record.slot };
      }
      return runtime.applyCloudSyncMemory(record, options);
    },

    applyProject(record: CloudSyncProjectRecordV1) {
      const workspace = getWorkspaceRuntime();
      return workspace
        ? applySyncedProject(workspace, getFounderRuntime(), record)
        : { changed: false, localProjectId: record.id };
    },

    conversationProjects() {
      return (
        getFounderRuntime()?.conversationProjects() ??
        new Map<string, string | null>()
      );
    },

    moveConversation(conversationId, projectId) {
      getFounderRuntime()?.moveConversationToProject(
        conversationId,
        projectId,
        projectId ? { validProjectIds: [projectId] } : undefined,
      );
    },

    arrangeProjects(incoming, agreed) {
      const workspace = getWorkspaceRuntime();
      return workspace
        ? arrangeSyncedProjects(workspace, incoming, agreed)
        : { changed: false, waiting: {} };
    },

    async applySkill(record: CloudSyncSkillRecordV1) {
      const studio = requireSkillsStudio();
      const existing = await studio.get(record.name).catch(() => undefined);
      if (
        existing &&
        existing.body === record.body &&
        existing.title === record.title &&
        existing.description === record.description &&
        existing.enabled === record.enabled
      ) {
        return { changed: false };
      }
      await studio.save(skillRecordToSaveInput(record));
      return { changed: true };
    },

    exportConversations(projectIds) {
      const runtime = getFounderRuntime();
      if (!runtime) return [];
      return runtime.exportCloudSyncConversations(projectIds);
    },

    exportMemories() {
      const runtime = getFounderRuntime();
      if (!runtime) return [];
      return runtime.exportCloudSyncMemories();
    },

    exportProjects() {
      const workspace = getWorkspaceRuntime();
      const runtime = getFounderRuntime();
      if (!workspace) return [];
      return workspace.projectCatalogue().projects.map((project) => {
        const settings = runtime?.getProjectSettings(project.id);
        return {
          archived: project.status === "archived",
          id: project.id,
          instructions: settings?.instructions ?? "",
          name: project.name,
          ...(project.parentProjectId
            ? { parentProjectId: project.parentProjectId }
            : {}),
          ...(settings?.preferredModelId
            ? { preferredModelId: settings.preferredModelId }
            : {}),
          ...(settings?.preferredRouteId
            ? { preferredRouteId: settings.preferredRouteId }
            : {}),
          updatedAt: settings?.updatedAt ?? project.updatedAt,
        };
      });
    },

    async exportSkills() {
      let studio;
      try {
        studio = requireSkillsStudio();
      } catch {
        return [];
      }
      const all = await studio.list();
      return all
        .filter(
          (skill) =>
            skill.source === "custom" ||
            (skill.source === "built_in" && skill.customized === true),
        )
        .map((skill) => ({
          body: skill.body,
          category: skill.category,
          description: skill.description,
          enabled: skill.enabled !== false,
          inputs: skill.inputs,
          ...(skill.mode ? { mode: skill.mode } : {}),
          name: skill.name,
          ...(skill.requestedTools
            ? { requestedTools: skill.requestedTools }
            : {}),
          ...(skill.scope ? { scope: skill.scope } : {}),
          title: skill.title,
        }));
    },

    async exportProviderKeys() {
      const runtime = getFounderRuntime();
      if (!runtime) return [];
      return runtime.exportCloudSyncProviderKeys();
    },

    async applyProviderKey(record, options) {
      const runtime = getFounderRuntime();
      if (!runtime) return { changed: false };
      return runtime.applyCloudSyncProviderKey(record, options);
    },

    applyRegionalPreferences(record) {
      const runtime = getFounderRuntime();
      if (!runtime) return { changed: false };
      const local = runtime.loadRegionalPreferences?.();
      if (!local) return { changed: false };
      const remoteMs = record.updatedAt ? Date.parse(record.updatedAt) : NaN;
      const localMs = local.updatedAt ? Date.parse(local.updatedAt) : 0;
      if (!Number.isFinite(remoteMs) || remoteMs <= localMs) {
        return { changed: false, keptLocal: true };
      }
      const same =
        local.unitSystem === record.unitSystem &&
        local.regionCountry === record.regionCountry &&
        local.currencyDisplay === record.currencyDisplay &&
        local.dateFormat === record.dateFormat;
      if (same) return { changed: false };
      runtime.saveRegionalPreferences?.(record);
      return { changed: true };
    },

    exportRegionalPreferences() {
      return getFounderRuntime()?.loadRegionalPreferences?.();
    },

    exportConnections: (state, choice, bindings) =>
      ownConnectionsV1(apps, state, choice, bindings),

    onConnectionsChanged() {
      void sharedCarriedCatchUp?.().catch(() => undefined);
    },

    onDataChanged() {
      getCompanionServer()?.publishConversationsChanged();
      const win = getPrimaryWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send("teyrin:cloud-sync:updated", {
          updatedAt: new Date().toISOString(),
        });
      }
    },

    onProviderKeysChanged() {
      const win = getPrimaryWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send("teyrin:cloud-sync:updated", {
          updatedAt: new Date().toISOString(),
        });
      }
    },
  };

  const channel = readSyncChannel(app.getAppPath());
  const loading = CloudSyncRuntime.create({
    channel,
    dataBridge,
    encryption: safeStorage,
    file: join(app.getPath("userData"), "secure", "cloud-sync.enc"),
    getDeletionLicence: async () =>
      (await openSubscription()).anyLicenceForDeletion(),
    getPaidLicence: async () => (await openSubscription()).paidLicence(),
  });
  sharedCloudSyncLoading = loading;
  const emitCloudStatusChanged = () => {
    void publishComputerCloudStatus(getCompanionServer, getPrimaryWindow);
  };
  sharedCloudSyncNotify = emitCloudStatusChanged;
  registerDesktopCloudTokenAuthorityProvider(
    async () => (await loading).tokenAuthority,
  );

  let ownConnectionsMark = "";
  const carrying = createCarriedConnections({
    apps,
    availability: async () => {
      const runtime = await loading;
      if (!channel || !(await runtime.isCloudSyncEnabled())) return "off";
      if (!(await runtime.readConnectionSharing()).all) return "off";
      const isOpen =
        getDeveloperRuntime() && getMicrosoftRuntime() && getFounderRuntime();
      // A plan that cannot be checked just now is no reason to take apps away.
      return isOpen && (await (await openSubscription()).paidLicence())
        ? "on"
        : "wait";
    },
    store: () => loading,
  });
  sharedCarriedCatchUp = async () => {
    if (await carrying.catchUp()) {
      emitCloudStatusChanged();
      getCompanionServer()?.publishConversationsChanged();
    }
    // Something connected here since the last sync goes out with the next look.
    const runtime = await loading;
    const own = await ownConnectionsV1(
      apps,
      await runtime.readCarriedConnections(),
      await runtime.readConnectionSharing(),
      await runtime.listPersistedPromotedCloudConnectors(),
    );
    ownConnectionsMark = (own?.connections ?? [])
      .map(({ connection }) => connectionDigestV1(connection))
      .join();
  };

  if (channel) {
    const runBackgroundSync = () =>
      void loading
        .then((runtime) => runtime.syncIfEnabled())
        .catch(() => undefined)
        .then(() => catchUpSharingAndCarrying())
        .catch(() => undefined);
    setTimeout(runBackgroundSync, AUTO_SYNC_STARTUP_DELAY_MS).unref();
    setInterval(runBackgroundSync, AUTO_SYNC_INTERVAL_MS).unref();

    let shownProjects: string | undefined;
    const watch = new CloudSyncWatchV1({
      catchUp: async (changedHere) => (await loading).catchUp(changedHere),
      contentMark: () => {
        const projects = JSON.stringify(dataBridge.exportProjects());
        if (shownProjects !== undefined && shownProjects !== projects) {
          // A connected phone hears about chats already, but not about projects.
          getCompanionServer()?.publishConversationsChanged();
        }
        shownProjects = projects;
        return (
          projects +
          (getFounderRuntime()?.syncedContentMark() ?? "") +
          ownConnectionsMark
        );
      },
      inUse: () => getPrimaryWindow()?.isFocused() === true,
    });
    setTimeout(() => {
      setInterval(() => void watch.tick(), WATCH_TICK_MS).unref();
      app.on("browser-window-focus", () => void watch.wake());
      powerMonitor.on("resume", () => void watch.wake());
    }, AUTO_SYNC_STARTUP_DELAY_MS).unref();
  }

  secureHandle("teyrin:cloud-sync:status", "workspace.read", async () =>
    (await loading).status(),
  );

  secureHandle(
    "teyrin:cloud-sync:check-shared-before-switch",
    "workspace.read",
    async () => (await loading).checkSharedVaultBeforeSwitch(),
  );

  secureHandle(
    "teyrin:cloud-sync:setup-new",
    "workspace.configure",
    async (raw) => {
      const migrateSharedConnectors =
        raw &&
        typeof raw === "object" &&
        (raw as Record<string, unknown>)["migrateSharedConnectors"] === true;
      const result = await (
        await loading
      ).setupNewVault(
        migrateSharedConnectors ? { migrateSharedConnectors: true } : undefined,
      );
      emitCloudStatusChanged();
      return result;
    },
  );

  // For people who subscribed before the plan covered this. New subscribers
  // are never asked.
  secureHandle(
    "teyrin:cloud-sync:accept-plan-extras",
    "workspace.configure",
    async (accepted: unknown) => {
      if (accepted === true) await startCloudPlan({ everything: true });
      else await (await loading).declinePlanExtras();
      return (await loading).status();
    },
  );

  secureHandle(
    "teyrin:cloud-sync:acknowledge-recovery-key",
    "workspace.configure",
    async () => {
      const status = await (await loading).acknowledgeRecoveryKeyBackup();
      emitCloudStatusChanged();
      return status;
    },
  );

  secureHandle(
    "teyrin:cloud-sync:connect-existing",
    "workspace.configure",
    (raw) => {
      const migrateSharedConnectors =
        raw &&
        typeof raw === "object" &&
        (raw as Record<string, unknown>)["migrateSharedConnectors"] === true;
      return openSecureKeyEntry(
        {
          confirmation:
            "Connect this computer to your existing encrypted Cloud Sync vault with the recovery key you entered? Your chats, projects, and custom skills will sync end-to-end encrypted.",
          fieldLabel: "Cloud Sync recovery key",
          heading: "Enter your Cloud Sync recovery key",
          label: "Cloud Sync recovery key",
          secretKind: "password",
          target: "cloud_sync_recovery_key",
        },
        async (rawKey) => {
          const result = await (
            await loading
          ).connectExistingVault(
            rawKey,
            migrateSharedConnectors
              ? { migrateSharedConnectors: true }
              : undefined,
          );
          emitCloudStatusChanged();
          return result;
        },
      );
    },
  );

  secureHandle(
    "teyrin:cloud-sync:pause-previous-briefings",
    "workspace.configure",
    async () => (await loading).pausePreviousVaultBriefings(),
  );

  secureHandle(
    "teyrin:cloud-sync:reveal-key",
    "workspace.configure",
    async () => {
      await requireNativeConfirmation(
        "Show Cloud Sync recovery key",
        "Anyone with this key can decrypt your synced chats and cloud backups. Only view or copy it to store in your password manager or link another computer.",
      );
      return (await loading).revealRecoveryKey();
    },
  );

  secureHandle("teyrin:cloud-sync:sync-now", "workspace.configure", async () =>
    (await loading).syncNow(),
  );

  secureHandle(
    "teyrin:cloud-sync:set-sync-deletions",
    "workspace.configure",
    async (raw) => {
      const enabled =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["enabled"] === "boolean"
          ? ((raw as Record<string, unknown>)["enabled"] as boolean)
          : true;
      return (await loading).setSyncDeletions(enabled);
    },
  );

  secureHandle(
    "teyrin:cloud-sync:set-phone-wake-alerts",
    "workspace.configure",
    async (raw) => {
      const enabled =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["enabled"] === "boolean"
          ? ((raw as Record<string, unknown>)["enabled"] as boolean)
          : true;
      return (await loading).setPhoneWakeAlerts(enabled);
    },
  );

  secureHandle(
    "teyrin:cloud-sync:set-sync-provider-keys",
    "workspace.configure",
    async (raw) => {
      const enabled =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["enabled"] === "boolean"
          ? ((raw as Record<string, unknown>)["enabled"] as boolean)
          : false;
      if (enabled && !(await (await loading).hasAgreedToPlan())) {
        await requireNativeConfirmation(
          "Turn on Encrypted API Key Sync",
          "Your AI model provider API keys (such as OpenAI, Anthropic, Mistral, DeepSeek, Google Gemini and OpenRouter) will be encrypted on this computer using a separate vault key derived from your Sync Recovery Key before upload, so your other computers and linked phone can use the same models without re-typing keys.\n\nTeyrin servers never see your keys, backups never store them, and local CLI logins, OAuth sessions and shell permissions are never synced. If you ever lose a device, revoke it in Settings and rotate synced API keys at your provider.",
        );
      }
      return (await loading).setSyncProviderKeys(enabled);
    },
  );

  secureHandle(
    "teyrin:cloud-sync:remove-synced-provider-keys",
    "workspace.configure",
    async () => {
      await requireNativeConfirmation(
        "Remove synced API keys from cloud",
        "Turn off Encrypted API Key Sync on this computer and delete synced provider API key envelopes from your encrypted cloud vault? API keys already saved on this computer stay untouched.",
      );
      return (await loading).removeSyncedProviderKeysFromCloud();
    },
  );

  secureHandle(
    "teyrin:cloud-sync:create-backup",
    "workspace.configure",
    async (raw) => {
      const label =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["label"] === "string"
          ? ((raw as Record<string, unknown>)["label"] as string)
          : undefined;
      return (await loading).createBackup(label);
    },
  );

  secureHandle("teyrin:cloud-sync:list-backups", "workspace.read", async () =>
    (await loading).listBackups(),
  );

  secureHandle(
    "teyrin:cloud-sync:delete-backup",
    "workspace.configure",
    async (raw) => {
      const snapshotId =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["snapshotId"] === "string"
          ? ((raw as Record<string, unknown>)["snapshotId"] as string)
          : "";
      await requireNativeConfirmation(
        "Delete encrypted cloud backup",
        "Permanently delete this encrypted cloud backup snapshot? Your local chats and remaining cloud backups will stay untouched.",
      );
      await (await loading).deleteBackup(snapshotId);
      return { deleted: true, snapshotId };
    },
  );

  secureHandle(
    "teyrin:cloud-sync:restore-backup",
    "workspace.configure",
    async (raw) => {
      const snapshotId =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["snapshotId"] === "string"
          ? ((raw as Record<string, unknown>)["snapshotId"] as string)
          : "";
      await requireNativeConfirmation(
        "Restore encrypted cloud backup",
        "Restore chats, projects, and custom skills from this cloud backup? Any chats that changed on this computer will be kept alongside a labelled sync copy so nothing is lost.",
      );
      return (await loading).restoreBackup(snapshotId);
    },
  );

  secureHandle("teyrin:cloud-sync:list-devices", "workspace.read", async () =>
    (await loading).listDevices(),
  );

  secureHandle(
    "teyrin:cloud-sync:revoke-device",
    "workspace.configure",
    async (raw) => {
      const deviceId =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["deviceId"] === "string"
          ? ((raw as Record<string, unknown>)["deviceId"] as string)
          : "";
      await requireNativeConfirmation(
        "Revoke computer from Cloud Sync",
        "This computer will immediately stop syncing with your encrypted cloud vault. Local files already on that computer are not affected.",
      );
      return (await loading).revokeDevice(deviceId);
    },
  );

  secureHandle("teyrin:cloud-sync:disable", "workspace.configure", async () => {
    await requireNativeConfirmation(
      "Turn off Cloud Sync on this computer",
      "This computer will stop syncing and forget its recovery key. Your chats, projects, and skills on this computer — and your encrypted cloud copies — remain untouched.",
    );
    const status = await (await loading).disableOnThisComputer();
    emitCloudStatusChanged();
    return status;
  });

  secureHandle(
    "teyrin:cloud-sync:delete-cloud-data",
    "workspace.configure",
    async () => {
      await requireNativeConfirmation(
        "Delete all synced cloud data",
        "Permanently delete every encrypted chat, project, skill, cloud backup, and connected device record from Teyrin's sync server? Everything stored locally on this computer stays untouched.",
      );
      const runtime = await loading;
      const { recoveryKey } = await runtime.exportPhoneHandoffData();
      const status = await runtime.deleteAllCloudData();
      // They would open chats that are no longer there.
      if (recoveryKey) {
        await openPasskeys()
          .remove(recoveryKey)
          .catch(() => undefined);
      }
      emitCloudStatusChanged();
      return status;
    },
  );

  secureHandle(
    "teyrin:cloud-sync:create-device-transfer-code",
    "workspace.configure",
    async () => (await openSubscription()).createDeviceTransferCode(),
  );

  secureHandle(
    "teyrin:cloud-sync:list-cloud-connectors",
    "workspace.read",
    async () => {
      const googleCloudConnectorsEnabled = isGoogleCloudConnectorsEnabled();
      if (!channel) {
        return {
          available: false,
          cloudSyncEnabled: false,
          connectors: [],
          googleCloudConnectorsEnabled,
          hasPaidPlan: false,
        };
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        return {
          available: true,
          cloudSyncEnabled: false,
          connectors: [],
          googleCloudConnectorsEnabled,
          hasPaidPlan: false,
        };
      }
      const runtime = await loading;
      const cloudSyncEnabled = await runtime.isCloudSyncEnabled();
      try {
        const ownerId = await runtime.getCloudOwnerId();
        const list = () =>
          listPromotedCloudConnectors({
            licenceToken: paid.token,
            ownerId,
            serviceUrl: channel.serviceUrl,
          });
        let connectors = await list();
        await sharing.removedElsewhere(
          await runtime
            .reconcilePromotedCloudConnectors(
              connectors,
              ownerId,
              await sameAccountCheck(),
            )
            .catch(() => []),
        );
        const { all: sharesAll } = await runtime.readConnectionSharing();
        const isShared = new Set(connectors.map((item) => item.connectorId));
        const before = isShared.size;
        if (sharesAll) {
          await catchUpConnectionSharing();
          const after = await runtime.listPersistedPromotedCloudConnectors();
          if (after.length !== before) connectors = await list();
        }
        return {
          sharesAll,
          available: true,
          cloudSyncEnabled,
          connectors,
          googleCloudConnectorsEnabled,
          hasPaidPlan: true,
        };
      } catch (error) {
        return {
          available: true,
          cloudSyncEnabled,
          connectors: [],
          error:
            error instanceof Error
              ? error.message
              : "Could not load cloud connector status.",
          googleCloudConnectorsEnabled,
          hasPaidPlan: true,
        };
      }
    },
  );

  /**
   * GitHub and Microsoft are found by name alone, and the copy in Teyrin Cloud
   * may be for a different account from the one signed in here.
   */
  const sameAccountCheck = async () => {
    const microsoft = getMicrosoftRuntime()?.accountForOtherComputers();
    const developer = await getDeveloperRuntime()
      ?.connectionsForOtherComputers()
      .catch(() => []);
    const github = developer?.find(({ provider }) => provider === "github");
    const names: Readonly<Record<string, string | undefined>> = {
      github: github?.displayIdentity && `GitHub (${github.displayIdentity})`,
      microsoft_365:
        microsoft?.displayIdentity &&
        `Microsoft 365 (${microsoft.displayIdentity})`,
    };
    return (copy: PromotedCloudConnectorViewV1) =>
      !(copy.connectorId in names) ||
      names[copy.connectorId] === copy.displayName;
  };

  const requirePaidChannel = async () => {
    if (!channel) {
      throw new Error("Teyrin Cloud is not configured in this build.");
    }
    const paid = await (await openSubscription()).paidLicence();
    if (!paid) {
      throw new Error(
        "Using connectors on your phone when this computer is off requires a Cloud Sync, Plus, or Pro plan.",
      );
    }
    return { channel, paid };
  };

  const shareConnection = async (connection: ShareableConnectionV1) => {
    const { channel, paid } = await requirePaidChannel();
    const runtime = await loading;
    const { connectorId, mcpServerId } = connection;
    let providerKind: CloudConnectorProviderKindV1 = connection.providerKind;
    let displayName: string;
    let endpointUrl: string | undefined;
    let oauthBundle: CloudConnectorOAuthBundleV1 | undefined;
    let resolvedMcpServerId: string | undefined = mcpServerId;
    let secret: string | undefined;

    if (connection.providerKind === "microsoft_365") {
      const exported =
        await getMicrosoftRuntime()?.exportCloudConnectorCredential();
      if (!exported) {
        throw new Error(
          "Connect Microsoft 365 on this computer first before enabling phone cloud access.",
        );
      }
      displayName = exported.displayName;
      oauthBundle = exported.oauthBundle;
    } else if (connection.providerKind === "github") {
      const exported =
        await getDeveloperRuntime()?.exportCloudConnectorCredential("github");
      if (!exported) {
        throw new Error(
          "Connect GitHub on this computer first before enabling phone cloud access.",
        );
      }
      displayName = exported.displayName;
      oauthBundle = exported.oauthBundle;
    } else if (connection.providerKind === "notion") {
      const nativeExported =
        await getDeveloperRuntime()?.exportCloudConnectorCredential("notion");
      if (nativeExported) {
        displayName = nativeExported.displayName;
        oauthBundle = nativeExported.oauthBundle;
      } else {
        const mcpExported =
          await getFounderRuntime()?.exportMcpCloudConnectorCredential(
            mcpServerId ?? "notion",
          );
        if (!mcpExported) {
          throw new Error(
            "Connect Notion on this computer first before enabling phone cloud access.",
          );
        }
        providerKind = "remote_mcp";
        displayName = mcpExported.displayName;
        endpointUrl = mcpExported.endpointUrl;
        oauthBundle = mcpExported.oauthBundle;
        resolvedMcpServerId = mcpExported.serverId;
        secret = mcpExported.secret;
      }
    } else if (
      connection.providerKind === "linear" ||
      connection.providerKind === "stripe" ||
      connection.providerKind === "remote_mcp"
    ) {
      const mcpExported =
        await getFounderRuntime()?.exportMcpCloudConnectorCredential(
          mcpServerId ?? connectorId,
        );
      if (!mcpExported) {
        throw new Error(
          `Connect ${connection.name} as a remote HTTPS connector on this computer first before enabling phone cloud access.`,
        );
      }
      // Hosted MCP OAuth/header connectors execute via their public HTTPS MCP endpoint.
      providerKind = "remote_mcp";
      displayName = mcpExported.displayName;
      endpointUrl = mcpExported.endpointUrl;
      oauthBundle = mcpExported.oauthBundle;
      resolvedMcpServerId = mcpExported.serverId;
      secret = mcpExported.secret;
    } else {
      throw new Error(
        "Google Workspace desktop-to-cloud promotion is not enabled in this build.",
      );
    }

    const ownerId = await runtime.getCloudOwnerId();
    const promoted = await promoteConnectorToCloud({
      connectorId,
      displayName,
      ...(endpointUrl ? { endpointUrl } : {}),
      explicitOptIn: true,
      licenceToken: paid.token,
      ...(oauthBundle ? { oauthBundle } : {}),
      ownerId,
      providerKind,
      ...(secret ? { secret } : {}),
      serviceUrl: channel.serviceUrl,
    });
    const usesCloudTokenVault = Boolean(
      oauthBundle &&
      (oauthBundle.refreshToken || oauthBundle.expiresAt !== undefined),
    );
    await runtime.recordPromotedCloudConnector({
      connectorId: promoted.connector.connectorId,
      ...(resolvedMcpServerId ? { mcpServerId: resolvedMcpServerId } : {}),
      providerKind: promoted.connector.providerKind,
      updatedAt: promoted.connector.updatedAt,
      ownerId,
      usesCloudTokenVault,
    });
    return promoted.connector;
  };

  /** Keeps the sign-in on this computer, unless it is being disconnected. */
  const removeCloudCopy = async (connectorId: string, keepSignIn: boolean) => {
    if (!channel) {
      throw new Error("Teyrin Cloud is not configured in this build.");
    }
    const deletionLic =
      (await (await openSubscription()).paidLicence()) ??
      (await (await openSubscription()).anyLicenceForDeletion());
    if (!deletionLic) {
      throw new Error(
        "No subscription licence was found on this computer to remove cloud connector credentials.",
      );
    }
    const runtime = await loading;
    const existingBinding =
      await runtime.getPromotedCloudConnector(connectorId);
    const ownerId = await runtime.getCloudOwnerId();

    // Smaller Point #1 — Two-phase safe `/demote` handback:
    // 1) POST /demote { commitAfterSave: true } returns any rotated OAuth
    //    bundle + commitToken WITHOUT deleting the cloud copy yet.
    // 2) Save into Desktop OS safeStorage and verify `saved === true`.
    // 3) ONLY AFTER verified local save does `revokeCloudConnector` call
    //    POST /demote-confirm { commitToken } to wipe the cloud copy!
    await revokeCloudConnector({
      connectorId,
      licenceToken: deletionLic.token,
      ownerId,
      saveHandedBackOAuthBundle: async (oauthBundle) => {
        if (!keepSignIn) return true;
        if (
          connectorId === "microsoft_365" ||
          existingBinding?.providerKind === "microsoft_365"
        ) {
          const msRuntime = getMicrosoftRuntime();
          if (!msRuntime) return false;
          return (
            (await msRuntime.importHandedBackOAuthBundle(oauthBundle)) === true
          );
        }
        if (
          connectorId === "github" ||
          existingBinding?.providerKind === "github"
        ) {
          const devRuntime = getDeveloperRuntime();
          if (!devRuntime) return false;
          return (
            (await devRuntime.importHandedBackGitHubOAuthBundle(
              oauthBundle,
            )) === true
          );
        }
        const founderRuntime = getFounderRuntime();
        if (!founderRuntime) return false;
        return (
          (await founderRuntime.importMcpHandedBackOAuthBundle(
            existingBinding?.mcpServerId ?? connectorId,
            oauthBundle,
          )) === true
        );
      },
      serviceUrl: channel.serviceUrl,
    }).catch((error: unknown) => {
      // Already removed, from the phone for example. That is what was asked.
      const isAlreadyGone =
        error instanceof CloudConnectorNotFoundError &&
        existingBinding?.ownerId === ownerId;
      if (!isAlreadyGone) throw error;
    });

    await runtime.removePromotedCloudConnector(connectorId);
  };

  const sharing = new ConnectionSharingV1({
    agreed: async () => (await loading).hasAgreedToPlan(),
    availability: async () => {
      if (!channel) return "unavailable";
      if (!(await (await openSubscription()).paidLicence())) {
        return "needs_plan";
      }
      return (await (await loading).isCloudSyncEnabled())
        ? "ready"
        : "needs_sync";
    },
    confirm: requireNativeConfirmation,
    deleteCopy: (connectorId) => removeCloudCopy(connectorId, false),
    leaveOut: async (id) => {
      const runtime = await loading;
      const isFromElsewhere = await carrying.leaveOut(id);
      for (const binding of await runtime.listPersistedPromotedCloudConnectors()) {
        const isIt = binding.connectorId === id || binding.mcpServerId === id;
        if (binding.carried && isIt) {
          await runtime.removePromotedCloudConnector(binding.connectorId);
        }
      }
      return isFromElsewhere;
    },
    listConnected: async () => {
      const developer = getDeveloperRuntime();
      const providers = developer
        ? connectedDeveloperProvidersV1(developer)
        : new Set<string>();
      const [microsoft, mcpServers] = await Promise.all([
        getMicrosoftRuntime()?.getState(),
        getFounderRuntime()?.listMcpServers(),
      ]);
      const state = await (await loading).readCarriedConnections();
      const brought = broughtHereV1(state);
      return shareableConnectionsV1({
        directory: getConnectorDirectory(),
        github: providers.has("github"),
        mcpServers: mcpServers ?? [],
        microsoft: Boolean(microsoft?.connections.length),
        notion: providers.has("notion"),
      }).map((connection) => {
        const connectorId =
          brought.get(connection.listId) ?? connection.connectorId;
        return isFromElsewhereV1(state, connectorId)
          ? { ...connection, connectorId, elsewhere: true }
          : connection;
      });
    },
    listPaused: async () =>
      ((await getFounderRuntime()?.listMcpServers()) ?? [])
        .filter((server) => !server.enabled)
        .map((server) => server.id),
    listShared: async () => {
      const runtime = await loading;
      const state = await runtime.readCarriedConnections();
      return (await runtime.listPersistedPromotedCloudConnectors()).map(
        (binding) => ({
          ...binding,
          elsewhere: isFromElsewhereV1(state, binding.connectorId),
        }),
      );
    },
    readChoice: async () => (await loading).readConnectionSharing(),
    saveChoice: async (choice) => (await loading).saveConnectionSharing(choice),
    share: shareConnection,
    stopSharing: (connectorId) => removeCloudCopy(connectorId, true),
  });
  sharedConnectionSharing = sharing;

  const readConnectorId = (raw: unknown): string => {
    const connectorId =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)["connectorId"]
        : undefined;
    return normalizeCloudConnectorId(
      typeof connectorId === "string" ? connectorId : "",
    );
  };

  secureHandle(
    "teyrin:cloud-sync:share-all-connections",
    "workspace.configure",
    async (enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("Choose on or off.");
      }
      return { failed: await sharing.setAll(enabled) };
    },
  );

  secureHandle(
    "teyrin:cloud-sync:promote-connector",
    "workspace.configure",
    async (raw) => {
      await requirePaidChannel();
      const input =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      if (input["explicitOptIn"] !== true) {
        throw new Error(
          "Explicit opt-in is required before promoting a connector to Teyrin Cloud.",
        );
      }
      if (!isValidCloudConnectorProviderKind(input["providerKind"])) {
        throw new TypeError("Unsupported cloud connector provider kind.");
      }
      if (input["providerKind"] === "google_workspace") {
        throw new Error(
          "Google Workspace stays desktop-only until Google Cloud (CASA) verification is enabled.",
        );
      }
      return {
        connector: await sharing.setOne(readConnectorId(raw), true),
        ok: true as const,
        promoted: true as const,
      };
    },
  );

  secureHandle(
    "teyrin:cloud-sync:revoke-cloud-connector",
    "workspace.configure",
    async (raw) => {
      const connectorId = readConnectorId(raw);
      const known = (await sharing.view()).connections.some(
        (connection) => connection.connectorId === connectorId,
      );
      // Rule 1: NEVER return `oauthBundle` or any token across IPC to renderer.
      if (known) await sharing.setOne(connectorId, false);
      else await removeCloudCopy(connectorId, true);
      return { connectorId, deleted: true as const, ok: true as const };
    },
  );

  secureHandle(
    "teyrin:cloud-sync:list-cloud-briefings",
    "workspace.read",
    async () => {
      if (!channel) {
        return {
          available: false,
          briefings: [],
          hasPaidPlan: false,
        };
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        return {
          available: true,
          briefings: [],
          hasPaidPlan: false,
        };
      }
      try {
        const ownerId = await (await loading).getCloudOwnerId();
        const result = await listCloudBriefings({
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        });
        return {
          available: true,
          briefings: result.briefings,
          hasPaidPlan: true,
        };
      } catch (error) {
        return {
          available: true,
          briefings: [],
          error:
            error instanceof Error
              ? error.message
              : "Could not load 24/7 cloud briefings.",
          hasPaidPlan: true,
        };
      }
    },
  );

  secureHandle(
    "teyrin:cloud-sync:save-cloud-briefing",
    "workspace.configure",
    async (raw) => {
      if (!channel) {
        throw new Error("Teyrin Cloud is not configured in this build.");
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        throw new Error(
          "24/7 Cloud Briefings require an active Teyrin Cloud plan.",
        );
      }
      const googleCloudConnectorsEnabled = isGoogleCloudConnectorsEnabled();
      const validated = validateCloudBriefingSaveInput(raw, {
        googleCloudConnectorsEnabled,
      });
      const ownerId = await (await loading).getCloudOwnerId();
      return saveCloudBriefing(
        {
          googleCloudConnectorsEnabled,
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        },
        {
          ...validated.body,
          id: validated.id,
        },
      );
    },
  );

  secureHandle(
    "teyrin:cloud-sync:delete-cloud-briefing",
    "workspace.configure",
    async (raw) => {
      if (!channel) {
        throw new Error("Teyrin Cloud is not configured in this build.");
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        throw new Error(
          "24/7 Cloud Briefings require an active Teyrin Cloud plan.",
        );
      }
      const rawId =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)["id"]
          : "";
      const id = normalizeCloudBriefingId(rawId);
      const ownerId = await (await loading).getCloudOwnerId();
      return deleteCloudBriefing(
        {
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        },
        id,
      );
    },
  );

  secureHandle(
    "teyrin:cloud-sync:list-cloud-briefing-runs",
    "workspace.read",
    async (raw) => {
      if (!channel) {
        return { runs: [] };
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        return { runs: [] };
      }
      const rawLimit =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)["limit"]
          : undefined;
      const limit = clampCloudBriefingRunsLimit(rawLimit);
      const ownerId = await (await loading).getCloudOwnerId();
      return listCloudBriefingRuns(
        {
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        },
        limit,
      );
    },
  );

  secureHandle(
    "teyrin:cloud-sync:run-cloud-briefing-now",
    "workspace.configure",
    async (raw) => {
      if (!channel) {
        throw new Error("Teyrin Cloud is not configured in this build.");
      }
      const paid = await (await openSubscription()).paidLicence();
      if (!paid) {
        throw new Error(
          "24/7 Cloud Briefings require an active Teyrin Cloud plan.",
        );
      }
      const rawId =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)["id"]
          : "";
      const id = normalizeCloudBriefingId(rawId);
      const ownerId = await (await loading).getCloudOwnerId();
      return runCloudBriefingNow(
        {
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        },
        id,
      );
    },
  );
}
