import { app, safeStorage } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  CloudSyncRuntime,
  readSyncChannel,
  skillRecordToSaveInput,
  type CloudSyncDataBridgeV1,
  type CloudSyncProjectRecordV1,
  type CloudSyncSkillRecordV1,
} from "./cloud-sync-runtime.js";
import type { MainIpcContext } from "./main-context.js";
import { openSubscription } from "./main-ipc-subscription.js";

const AUTO_SYNC_STARTUP_DELAY_MS = 15_000;
const AUTO_SYNC_INTERVAL_MS = 3 * 60_000;

let sharedCloudSyncLoading: Promise<CloudSyncRuntime> | undefined;

/** Returns the active Cloud Sync runtime once IPC has registered it. */
export function getCloudSyncRuntime(): Promise<CloudSyncRuntime> | undefined {
  return sharedCloudSyncLoading;
}

export function registerCloudSyncIpc(ctx: MainIpcContext): void {
  const {
    getCompanionServer,
    getFounderRuntime,
    getPrimaryWindow,
    getWorkspaceRuntime,
    openSecureKeyEntry,
    requireNativeConfirmation,
    requireSkillsStudio,
    secureHandle,
  } = ctx;

  const dataBridge: CloudSyncDataBridgeV1 = {
    applyConversation(record, options) {
      const runtime = getFounderRuntime();
      if (!runtime) {
        return { action: "unchanged", conversationId: record.id };
      }
      return runtime.applyCloudSyncConversation(record, options);
    },

    applyProject(record: CloudSyncProjectRecordV1) {
      const workspace = getWorkspaceRuntime();
      const runtime = getFounderRuntime();
      if (!workspace) {
        return { changed: false, localProjectId: record.id };
      }
      const catalogue = workspace.projectCatalogue();
      const existing =
        catalogue.projects.find((p) => p.id === record.id) ??
        catalogue.projects.find(
          (p) =>
            p.name.trim().toLowerCase() === record.name.trim().toLowerCase(),
        );
      let localProjectId: string;
      let changed = false;
      if (existing) {
        localProjectId = existing.id;
      } else {
        const created = workspace.createProject({
          expectedRevision: catalogue.revision,
          idempotencyKey: `cloud-sync-${randomUUID()}`,
          name: record.name.slice(0, 80),
        });
        localProjectId = created.project.id;
        changed = true;
      }
      if (runtime) {
        const currentSettings = runtime.getProjectSettings(localProjectId);
        const remoteNewer =
          !existing ||
          Date.parse(record.updatedAt) >
            Date.parse(currentSettings.updatedAt || "1970-01-01T00:00:00Z");
        if (
          remoteNewer &&
          (record.instructions !== currentSettings.instructions ||
            record.preferredModelId !== currentSettings.preferredModelId ||
            record.preferredRouteId !== currentSettings.preferredRouteId)
        ) {
          runtime.saveProjectSettings(localProjectId, {
            instructions: record.instructions,
            preferredModelId: record.preferredModelId ?? null,
            preferredRouteId: record.preferredRouteId ?? null,
          });
          changed = true;
        }
      }
      return { changed, localProjectId };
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

  if (channel) {
    const runBackgroundSync = () =>
      void loading
        .then((runtime) => runtime.syncIfEnabled())
        .catch(() => undefined);
    setTimeout(runBackgroundSync, AUTO_SYNC_STARTUP_DELAY_MS).unref();
    setInterval(runBackgroundSync, AUTO_SYNC_INTERVAL_MS).unref();
  }

  secureHandle("teyrin:cloud-sync:status", "workspace.read", async () =>
    (await loading).status(),
  );

  secureHandle("teyrin:cloud-sync:setup-new", "workspace.configure", async () =>
    (await loading).setupNewVault(),
  );

  secureHandle(
    "teyrin:cloud-sync:connect-existing",
    "workspace.configure",
    () =>
      openSecureKeyEntry(
        {
          confirmation:
            "Connect this computer to your existing encrypted Cloud Sync vault with the recovery key you entered? Your chats, projects, and custom skills will sync end-to-end encrypted.",
          fieldLabel: "Cloud Sync recovery key",
          heading: "Enter your Cloud Sync recovery key",
          label: "Cloud Sync recovery key",
          secretKind: "password",
          target: "cloud_sync_recovery_key",
        },
        async (rawKey) => (await loading).connectExistingVault(rawKey),
      ),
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
    "teyrin:cloud-sync:set-sync-provider-keys",
    "workspace.configure",
    async (raw) => {
      const enabled =
        raw &&
        typeof raw === "object" &&
        typeof (raw as Record<string, unknown>)["enabled"] === "boolean"
          ? ((raw as Record<string, unknown>)["enabled"] as boolean)
          : false;
      if (enabled) {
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
    return (await loading).disableOnThisComputer();
  });

  secureHandle(
    "teyrin:cloud-sync:delete-cloud-data",
    "workspace.configure",
    async () => {
      await requireNativeConfirmation(
        "Delete all synced cloud data",
        "Permanently delete every encrypted chat, project, skill, cloud backup, and connected device record from Teyrin's sync server? Everything stored locally on this computer stays untouched.",
      );
      return (await loading).deleteAllCloudData();
    },
  );
}
