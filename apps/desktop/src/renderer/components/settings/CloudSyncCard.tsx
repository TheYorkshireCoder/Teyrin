import { useCallback, useEffect, useState } from "react";

import { errorMessage } from "../../types/app";
import {
  formatRegionalDate,
  formatRegionalDateTime,
  useRegionalPreferences,
} from "../../utils/regional";
import { SettingRow } from "./SettingRow";

interface CloudSyncSkippedItem {
  readonly id: string;
  readonly reason: string;
  readonly reasonKind?: "local_only" | "other" | "secret" | "size";
  readonly title?: string;
}

interface CloudSyncStatus {
  readonly available: boolean;
  readonly backupPolicy?: {
    readonly dailyAutoLimit: number;
    readonly manualLimit: number;
    readonly monthlyAutoLimit: number;
    readonly retentionDays: number;
  };
  readonly canDeleteCloudData?: boolean;
  readonly cursor: number;
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly enabled: boolean;
  readonly hasPaidPlan: boolean;
  readonly hasPendingSetupRecovery?: boolean;
  readonly lastAutoBackupAt?: string;
  readonly lastBackupAttemptAt?: string;
  readonly lastBackupError?: string;
  readonly lastBackupStatus?: "failed" | "ok" | "skipped";
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly leftBehindVaultSummary?: {
    readonly briefingCount: number;
    readonly connectorCount: number;
  };
  readonly localCounts: {
    readonly conversations: number;
    readonly localOnlyExcluded?: number;
    readonly projects: number;
    readonly skills: number;
  };
  readonly oldestRestorePointAt?: string;
  readonly ownerScopeShared?: boolean;
  readonly phoneWakeAlerts?: boolean;
  readonly planId?: "business" | "cloud_sync" | "pro" | "professional";
  readonly planName?: string;
  readonly recoveryKeyBackupPending?: boolean;
  readonly serviceUrl?: string;
  readonly skippedItems: readonly CloudSyncSkippedItem[];
  readonly syncDeletions?: boolean;
  readonly syncProviderKeys?: boolean;
  readonly syncedProviderKeyIds?: readonly string[];
  readonly syncing: boolean;
}

interface CloudSyncRunResult {
  readonly conflicts: number;
  readonly pulled: number;
  readonly pushed: number;
  readonly skipped: readonly CloudSyncSkippedItem[];
  readonly status: CloudSyncStatus;
}

interface CloudSyncSnapshot {
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly kind?: "automatic" | "manual";
  readonly label: string;
  readonly recordCount: number;
  readonly skipped?: readonly CloudSyncSkippedItem[];
  readonly snapshotId: string;
}

const LEGACY_EXACT_AUTO_LABEL = /^Automatic daily backup \d{4}-\d{2}-\d{2}$/u;

function isAutomaticBackupSnapshot(snap: CloudSyncSnapshot): boolean {
  if (snap.kind === "automatic") return true;
  if (snap.kind === "manual") return false;
  return LEGACY_EXACT_AUTO_LABEL.test(snap.label);
}

interface CloudSyncDevice {
  readonly deviceId: string;
  readonly isCurrentDevice: boolean;
  readonly lastSeenAt: string;
  readonly name: string;
  readonly platform: string;
  readonly revoked: boolean;
}

interface CloudSyncRestoreResult {
  readonly conflicts: number;
  readonly restoredConversations: number;
  readonly restoredProjects: number;
  readonly restoredSkills: number;
}

interface CloudSyncDeviceTransferCode {
  readonly expiresAt: number;
  readonly transferCode: string;
}

interface CloudSyncBridge {
  readonly acknowledgeRecoveryKey?: () => Promise<CloudSyncStatus>;
  readonly checkSharedVaultBeforeSwitch?: () => Promise<CloudSyncStatus>;
  readonly connectExisting: (input?: {
    readonly migrateSharedConnectors?: boolean;
  }) => Promise<{
    readonly status: CloudSyncStatus;
    readonly syncResult: CloudSyncRunResult;
  }>;
  readonly createBackup: (input?: {
    readonly label?: string;
  }) => Promise<CloudSyncSnapshot>;
  readonly createDeviceTransferCode?: () => Promise<CloudSyncDeviceTransferCode>;
  readonly deleteBackup?: (input: {
    readonly snapshotId: string;
  }) => Promise<{ readonly deleted: boolean; readonly snapshotId: string }>;
  readonly deleteCloudData: () => Promise<CloudSyncStatus>;
  readonly disable: () => Promise<CloudSyncStatus>;
  readonly listBackups: () => Promise<readonly CloudSyncSnapshot[]>;
  readonly listDevices: () => Promise<readonly CloudSyncDevice[]>;
  readonly pausePreviousVaultBriefings?: () => Promise<{
    readonly pausedCount: number;
    readonly status: CloudSyncStatus;
  }>;
  readonly removeSyncedProviderKeys?: () => Promise<CloudSyncStatus>;
  readonly restoreBackup: (input: {
    readonly snapshotId: string;
  }) => Promise<CloudSyncRestoreResult>;
  readonly revealKey: () => Promise<{ readonly recoveryKey: string }>;
  readonly revokeDevice: (input: {
    readonly deviceId: string;
  }) => Promise<readonly CloudSyncDevice[]>;
  readonly setPhoneWakeAlerts?: (input: {
    readonly enabled: boolean;
  }) => Promise<CloudSyncStatus>;
  readonly setSyncDeletions?: (input: {
    readonly enabled: boolean;
  }) => Promise<CloudSyncStatus>;
  readonly setSyncProviderKeys?: (input: {
    readonly enabled: boolean;
  }) => Promise<CloudSyncStatus>;
  readonly setupNew: (input?: {
    readonly migrateSharedConnectors?: boolean;
  }) => Promise<{
    readonly recoveryKey: string;
    readonly status: CloudSyncStatus;
    readonly syncResult: CloudSyncRunResult;
  }>;
  readonly status: () => Promise<CloudSyncStatus>;
  readonly syncNow: () => Promise<CloudSyncRunResult>;
}

function getCloudSyncBridge(): CloudSyncBridge | undefined {
  return (window.teyrin as { readonly cloudSync?: CloudSyncBridge } | undefined)
    ?.cloudSync;
}

function formatDateTime(iso?: string, fallback = "Not synced yet"): string {
  if (!iso) return fallback;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return formatRegionalDateTime(parsed, undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatPlatform(platform: string): string {
  switch (platform) {
    case "macos":
      return "macOS";
    case "windows":
      return "Windows";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    case "ios":
      return "iOS";
    default:
      return platform;
  }
}

function describeSkippedSummary(
  skipped: readonly CloudSyncSkippedItem[],
): string {
  if (skipped.length === 0) return "";
  const parts = skipped.slice(0, 3).map((item) => {
    const label = item.title?.trim() || item.id;
    if (item.reasonKind === "secret") return `"${label}" (contains secret)`;
    if (item.reasonKind === "local_only") return `"${label}" (Local only)`;
    if (item.reasonKind === "size") return `"${label}" (over size limit)`;
    return `"${label}" (${item.reason})`;
  });
  const extra = skipped.length > 3 ? ` +${skipped.length - 3} more` : "";
  return `, kept local: ${parts.join(", ")}${extra}`;
}

const RECOVERY_KEY_REVEAL_TTL_MS = 60_000;

export function CloudSyncCard({
  onOpenPlansTab,
}: {
  readonly onOpenPlansTab?: () => void;
}) {
  useRegionalPreferences();
  const bridge = getCloudSyncBridge();
  const [status, setStatus] = useState<CloudSyncStatus | null>(null);
  const [backups, setBackups] = useState<readonly CloudSyncSnapshot[]>([]);
  const [devices, setDevices] = useState<readonly CloudSyncDevice[]>([]);
  const [backupLabel, setBackupLabel] = useState("");
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [transferCode, setTransferCode] =
    useState<CloudSyncDeviceTransferCode | null>(null);
  const [copiedTransferCode, setCopiedTransferCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingSharedVaultAction, setPendingSharedVaultAction] = useState<
    "connect_existing" | "setup_new" | null
  >(null);
  const [keptOldVaultNotice, setKeptOldVaultNotice] = useState(false);
  const [pausedOldBriefingsDone, setPausedOldBriefingsDone] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadCloudLists = useCallback(
    async (nextStatus: CloudSyncStatus) => {
      if (!bridge || !nextStatus.enabled || !nextStatus.hasPaidPlan) {
        setBackups([]);
        setDevices([]);
        return;
      }
      const [nextBackups, nextDevices] = await Promise.all([
        bridge.listBackups().catch(() => []),
        bridge.listDevices().catch(() => []),
      ]);
      setBackups(nextBackups);
      setDevices(nextDevices);
    },
    [bridge],
  );

  const refreshAll = useCallback(async () => {
    if (!bridge) return;
    try {
      const next = await bridge.status();
      setStatus(next);
      await loadCloudLists(next);
    } catch (err) {
      setError(errorMessage(err, "Could not load Cloud Sync status."));
    }
  }, [bridge, loadCloudLists]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Clear revealed secrets immediately whenever the window loses focus, the
  // tab/app hides, or the owner navigates away from Backup & Data.
  useEffect(() => {
    const clearSecrets = () => {
      setRecoveryKey(null);
      setCopiedKey(false);
      setTransferCode(null);
      setCopiedTransferCode(false);
    };
    const onVisibilityChange = () => {
      if (document.hidden) clearSecrets();
    };
    window.addEventListener("blur", clearSecrets);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", clearSecrets);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearSecrets();
    };
  }, []);

  // Separate timed auto-hide for the recovery key (60s).
  useEffect(() => {
    if (!recoveryKey) return;
    const timer = window.setTimeout(() => {
      setRecoveryKey(null);
      setCopiedKey(false);
    }, RECOVERY_KEY_REVEAL_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [recoveryKey]);

  // Separate expiry-bound auto-hide for one-time phone transfer codes.
  useEffect(() => {
    if (!transferCode) return;
    const remainingMs = transferCode.expiresAt - Date.now();
    if (remainingMs <= 0) {
      setTransferCode(null);
      setCopiedTransferCode(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setTransferCode(null);
      setCopiedTransferCode(false);
    }, remainingMs);
    return () => window.clearTimeout(timer);
  }, [transferCode]);

  async function executeSetupNew(migrateSharedConnectors: boolean) {
    if (!bridge) return;
    setPendingSharedVaultAction(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const wasShared = status?.ownerScopeShared === true;
      const result = await bridge.setupNew(
        migrateSharedConnectors ? { migrateSharedConnectors: true } : undefined,
      );
      setStatus(result.status);
      setRecoveryKey(result.recoveryKey);
      setCopiedKey(false);
      setKeptOldVaultNotice(wasShared && !migrateSharedConnectors);
      setPausedOldBriefingsDone(false);
      await loadCloudLists(result.status);
      const { conflicts, pulled, pushed, skipped } = result.syncResult;
      setNotice(
        `Cloud Sync is now on. Encrypted and uploaded ${pushed} ${pushed === 1 ? "item" : "items"}${pulled > 0 ? `, pulled ${pulled}` : ""}${conflicts > 0 ? `, kept ${conflicts} sync ${conflicts === 1 ? "copy" : "copies"}` : ""}${describeSkippedSummary(skipped)}. Save your recovery key below.`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not turn on Cloud Sync."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSetupNew() {
    if (!bridge) return;
    let currentShared = status?.ownerScopeShared === true;
    if (!currentShared) {
      try {
        const latest = bridge.checkSharedVaultBeforeSwitch
          ? await bridge.checkSharedVaultBeforeSwitch()
          : await bridge.status();
        setStatus((prev) => (prev ? { ...prev, ...latest } : latest));
        currentShared = latest.ownerScopeShared === true;
      } catch {
        // Proceed to setupNew which also enforces fail-closed membership check.
      }
    }
    if (currentShared) {
      setError(null);
      setNotice(null);
      setPendingSharedVaultAction("setup_new");
      return;
    }
    await executeSetupNew(false);
  }

  async function executeConnectExisting(migrateSharedConnectors: boolean) {
    if (!bridge) return;
    setPendingSharedVaultAction(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const wasShared = status?.ownerScopeShared === true;
      const result = await bridge.connectExisting(
        migrateSharedConnectors ? { migrateSharedConnectors: true } : undefined,
      );
      setStatus(result.status);
      setRecoveryKey(null);
      setKeptOldVaultNotice(wasShared && !migrateSharedConnectors);
      setPausedOldBriefingsDone(false);
      await loadCloudLists(result.status);
      const { conflicts, pulled, pushed, skipped } = result.syncResult;
      setNotice(
        `Connected to your sync vault. Pulled ${pulled} ${pulled === 1 ? "item" : "items"}, uploaded ${pushed}${conflicts > 0 ? `, preserved ${conflicts} sync ${conflicts === 1 ? "copy" : "copies"}` : ""}${describeSkippedSummary(skipped)}.`,
      );
    } catch (err) {
      const message = errorMessage(
        err,
        "Could not connect to your sync vault. Check your recovery key and try again.",
      );
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleConnectExisting() {
    if (!bridge) return;
    let currentShared = status?.ownerScopeShared === true;
    if (!currentShared) {
      try {
        const latest = bridge.checkSharedVaultBeforeSwitch
          ? await bridge.checkSharedVaultBeforeSwitch()
          : await bridge.status();
        setStatus((prev) => (prev ? { ...prev, ...latest } : latest));
        currentShared = latest.ownerScopeShared === true;
      } catch {
        // Proceed to connectExisting which also enforces fail-closed membership check.
      }
    }
    if (currentShared) {
      setError(null);
      setNotice(null);
      setPendingSharedVaultAction("connect_existing");
      return;
    }
    await executeConnectExisting(false);
  }

  async function handlePausePreviousVaultBriefings() {
    if (!bridge?.pausePreviousVaultBriefings) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await bridge.pausePreviousVaultBriefings();
      setStatus(result.status);
      setPausedOldBriefingsDone(true);
      setNotice(
        result.pausedCount > 0
          ? `Paused ${result.pausedCount} ${result.pausedCount === 1 ? "briefing" : "briefings"} on your previous vault.`
          : "No active briefings were running on your previous vault.",
      );
    } catch (err) {
      setError(
        errorMessage(
          err,
          "Could not pause briefings on your previous vault. Try again.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await bridge.syncNow();
      setStatus(result.status);
      await loadCloudLists(result.status);
      const { conflicts, pulled, pushed, skipped } = result;
      setNotice(
        pushed === 0 && pulled === 0
          ? "Everything is already up to date."
          : `Sync complete — uploaded ${pushed}, pulled ${pulled}${conflicts > 0 ? `, kept ${conflicts} sync ${conflicts === 1 ? "copy" : "copies"}` : ""}${describeSkippedSummary(skipped)}.`,
      );
    } catch (err) {
      setError(
        errorMessage(err, "Sync failed. Check your connection and try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSyncDeletions(enabled: boolean) {
    if (!bridge?.setSyncDeletions) return;
    setBusy(true);
    setError(null);
    try {
      const next = await bridge.setSyncDeletions({ enabled });
      setStatus(next);
      setNotice(
        enabled
          ? "Chat deletions will now sync across your connected computers."
          : "Chat deletions now stay on this computer only.",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not update deletion sync preference."));
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePhoneWakeAlerts(enabled: boolean) {
    if (!bridge?.setPhoneWakeAlerts) return;
    setBusy(true);
    setError(null);
    try {
      const next = await bridge.setPhoneWakeAlerts({ enabled });
      setStatus(next);
      setNotice(
        enabled
          ? "Phone wake alerts are on. Your phone gets a content-free ping when an approval is needed or a long run finishes."
          : "Phone wake alerts are off for this computer.",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not update phone wake alert setting."));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSyncProviderKeys(enabled: boolean) {
    if (!bridge?.setSyncProviderKeys) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await bridge.setSyncProviderKeys({ enabled });
      setStatus(next);
      setNotice(
        enabled
          ? next.syncedProviderKeyIds && next.syncedProviderKeyIds.length > 0
            ? `Encrypted API Key Sync is on (${next.syncedProviderKeyIds.join(", ")}). Your other opted-in computers and linked phone can now use these models without re-typing keys.`
            : "Encrypted API Key Sync is on. Any approved AI model API keys you add in Settings → Models will sync end-to-end encrypted to your other opted-in devices."
          : "Encrypted API Key Sync is turned off on this computer. Your local API keys remain untouched.",
      );
    } catch (err) {
      const message = errorMessage(
        err,
        "Could not update Encrypted API Key Sync.",
      );
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveSyncedProviderKeys() {
    if (!bridge?.removeSyncedProviderKeys) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await bridge.removeSyncedProviderKeys();
      setStatus(next);
      setNotice(
        "Synced provider API keys were removed from the cloud vault and Encrypted API Key Sync is now off. Keys already saved on this computer stay untouched.",
      );
    } catch (err) {
      const message = errorMessage(
        err,
        "Could not remove synced API keys from the cloud vault.",
      );
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRevealKey() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      const result = await bridge.revealKey();
      setRecoveryKey(result.recoveryKey);
      setCopiedKey(false);
      setStatus((prev) =>
        prev ? { ...prev, recoveryKeyBackupPending: false } : prev,
      );
    } catch (err) {
      const message = errorMessage(err, "Could not show recovery key.");
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleAcknowledgeRecoveryKey() {
    if (!bridge?.acknowledgeRecoveryKey) {
      setStatus((prev) =>
        prev ? { ...prev, recoveryKeyBackupPending: false } : prev,
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await bridge.acknowledgeRecoveryKey();
      setStatus(next);
    } catch (err) {
      setError(errorMessage(err, "Could not dismiss recovery key reminder."));
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyRecoveryKey() {
    if (!recoveryKey) return;
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopiedKey(true);
    } catch {
      setError(
        "Could not copy to clipboard — please select and copy the key manually.",
      );
    }
  }

  async function handleCreateTransferCode() {
    if (!bridge?.createDeviceTransferCode) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const created = await bridge.createDeviceTransferCode();
      setTransferCode(created);
      setCopiedTransferCode(false);
      setNotice(
        "One-time phone transfer code created. Enter it in the Teyrin app on your phone before it expires.",
      );
    } catch (err) {
      setError(
        errorMessage(err, "Could not create a phone transfer code. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyTransferCode() {
    if (!transferCode) return;
    try {
      await navigator.clipboard.writeText(transferCode.transferCode);
      setCopiedTransferCode(true);
    } catch {
      setError(
        "Could not copy to clipboard — please select and copy the code manually.",
      );
    }
  }

  async function handleCreateBackup() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const created = await bridge.createBackup(
        backupLabel.trim() ? { label: backupLabel.trim() } : {},
      );
      setBackupLabel("");
      const nextBackups = await bridge.listBackups().catch(() => [created]);
      setBackups(nextBackups);
      setNotice(
        `Encrypted cloud backup "${created.label}" saved (${created.recordCount} ${created.recordCount === 1 ? "item" : "items"}${describeSkippedSummary(created.skipped ?? [])}).`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not create cloud backup."));
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreBackup(snapshot: CloudSyncSnapshot) {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await bridge.restoreBackup({
        snapshotId: snapshot.snapshotId,
      });
      await refreshAll();
      setNotice(
        `Restored "${snapshot.label}" — ${result.restoredConversations} chats, ${result.restoredProjects} projects and ${result.restoredSkills} skills applied${result.conflicts > 0 ? ` (${result.conflicts} sync ${result.conflicts === 1 ? "copy" : "copies"} preserved)` : ""}.`,
      );
    } catch (err) {
      const message = errorMessage(err, "Could not restore cloud backup.");
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteBackup(snapshot: CloudSyncSnapshot) {
    if (!bridge?.deleteBackup) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await bridge.deleteBackup({ snapshotId: snapshot.snapshotId });
      await refreshAll();
      setNotice(`Deleted cloud backup "${snapshot.label}".`);
    } catch (err) {
      const message = errorMessage(err, "Could not delete cloud backup.");
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeDevice(device: CloudSyncDevice) {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await bridge.revokeDevice({ deviceId: device.deviceId });
      setDevices(updated);
      setNotice(
        `Revoked ${device.name}. It can no longer sync with your vault.`,
      );
    } catch (err) {
      const message = errorMessage(err, "Could not revoke device.");
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await bridge.disable();
      setStatus(next);
      setRecoveryKey(null);
      setBackups([]);
      setDevices([]);
      setNotice(
        "Cloud Sync is now turned off on this computer. Your local chats, projects and skills are untouched.",
      );
    } catch (err) {
      const message = errorMessage(err, "Could not turn off Cloud Sync.");
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCloudData() {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await bridge.deleteCloudData();
      setStatus(next);
      setRecoveryKey(null);
      setBackups([]);
      setDevices([]);
      setNotice(
        "All encrypted sync records, cloud backups and device registrations have been deleted from Teyrin's server. Everything on this computer stays intact.",
      );
    } catch (err) {
      const message = errorMessage(
        err,
        "Could not delete synced cloud data. Try again.",
      );
      if (!/cancel/iu.test(message)) {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!bridge || !status) {
    return null;
  }

  const canDeleteCloud =
    status.canDeleteCloudData ?? (status.available && status.hasPaidPlan);
  const localOnlyCount = status.localCounts.localOnlyExcluded ?? 0;

  const statusPill = !status.available
    ? "Unavailable"
    : !status.hasPaidPlan
      ? "Plan required"
      : status.enabled
        ? "On"
        : "Off";

  return (
    <section
      aria-labelledby="cloud-sync-heading"
      className="state-card"
      data-testid="cloud-sync-card"
    >
      <SettingRow
        detail="End-to-end encrypted sync and automatic daily backups across your devices. Encrypted with your recovery key before upload — Teyrin never sees your key."
        heading
        id="cloud-sync-heading"
        title="Cloud Sync & Encrypted Backups"
      >
        <span className="pill" data-testid="cloud-sync-status-pill">
          {statusPill}
        </span>
      </SettingRow>

      {!status.available ? (
        <p className="route-copy">
          Cloud Sync is not configured in this build. Use the local encrypted
          backup tools below to move your data manually.
        </p>
      ) : !status.hasPaidPlan ? (
        <div className="backup-preview-box">
          <p className="route-copy" style={{ margin: 0 }}>
            End-to-end encrypted multi-computer sync and automatic daily cloud
            backups (chats, projects and custom skills) are included with{" "}
            <strong>Cloud Sync (£7/month)</strong>,{" "}
            <strong>Plus (£12/month)</strong> and{" "}
            <strong>Pro (£30/month)</strong>. Your recovery key stays strictly
            on your devices.
          </p>
          <div className="backup-actions-row">
            {onOpenPlansTab && (
              <button
                className="primary-button"
                data-testid="cloud-sync-open-plans"
                onClick={onOpenPlansTab}
                type="button"
              >
                View plans
              </button>
            )}
            {canDeleteCloud && (
              <button
                className="secondary-button"
                data-testid="cloud-sync-delete-cloud"
                disabled={busy}
                onClick={() => void handleDeleteCloudData()}
                type="button"
              >
                Delete all synced cloud data
              </button>
            )}
          </div>
          {pendingSharedVaultAction && (
            <div
              aria-label="Shared vault connectors confirmation"
              className="backup-confirm-bar"
              data-testid="cloud-sync-shared-vault-dialog"
              role="dialog"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.5rem",
                  width: "100%",
                }}
              >
                <strong>
                  Move your connectors and briefings to the new vault? Your
                  other devices will lose access to them.
                </strong>
                <span className="muted" style={{ fontSize: "0.85rem" }}>
                  Choose &ldquo;Move to new vault&rdquo; to bring your cloud
                  connectors and scheduled briefings with you, or &ldquo;Keep on
                  old vault&rdquo; to leave them available for your other
                  devices.
                </span>
                <div className="backup-actions-row">
                  <button
                    className="primary-button"
                    data-testid="cloud-sync-confirm-move"
                    disabled={busy}
                    onClick={() =>
                      void (pendingSharedVaultAction === "setup_new"
                        ? executeSetupNew(true)
                        : executeConnectExisting(true))
                    }
                    type="button"
                  >
                    Move to new vault
                  </button>
                  <button
                    className="secondary-button"
                    data-testid="cloud-sync-confirm-keep"
                    disabled={busy}
                    onClick={() =>
                      void (pendingSharedVaultAction === "setup_new"
                        ? executeSetupNew(false)
                        : executeConnectExisting(false))
                    }
                    type="button"
                  >
                    Keep on old vault
                  </button>
                  <button
                    className="text-button"
                    data-testid="cloud-sync-confirm-cancel"
                    disabled={busy}
                    onClick={() => setPendingSharedVaultAction(null)}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}
          {canDeleteCloud && (
            <p className="muted" style={{ fontSize: "0.82rem", margin: 0 }}>
              Previously synced data is also purged automatically 30 days after
              a plan ends.
            </p>
          )}
        </div>
      ) : !status.enabled ? (
        <div className="backup-preview-box">
          {status.hasPendingSetupRecovery && (
            <div
              className="conn-alert conn-alert--warn"
              data-testid="cloud-sync-pending-recovery-banner"
              role="alert"
            >
              Setup didn&apos;t finish. Try again to restore your connectors.
            </div>
          )}
          <div className="backup-preview-stats">
            <div className="backup-stat">
              <span className="backup-stat__label">Chats ready</span>
              <strong className="backup-stat__value">
                {status.localCounts.conversations.toLocaleString()}
              </strong>
            </div>
            <div className="backup-stat">
              <span className="backup-stat__label">Projects</span>
              <strong className="backup-stat__value">
                {status.localCounts.projects.toLocaleString()}
              </strong>
            </div>
            <div className="backup-stat">
              <span className="backup-stat__label">Custom skills</span>
              <strong className="backup-stat__value">
                {status.localCounts.skills.toLocaleString()}
              </strong>
            </div>
            <div className="backup-stat">
              <span className="backup-stat__label">Plan</span>
              <strong className="backup-stat__value">
                {status.planName ?? "Paid"}
              </strong>
            </div>
          </div>
          <p className="route-copy" style={{ margin: 0 }}>
            Start a new encrypted sync vault on your first computer, or enter an
            existing recovery key to connect this computer to a vault you
            already set up.
          </p>
          <div
            data-testid="cloud-sync-scope-checklist"
            style={{
              border: "1px solid var(--teyrin-border)",
              borderRadius: "8px",
              display: "grid",
              fontSize: "0.84rem",
              gap: "0.3rem",
              padding: "0.6rem 0.75rem",
            }}
          >
            <div>
              <strong>Included in sync &amp; backups:</strong> ordinary chats,
              projects, custom skills, safe personal memories and region
              settings.
            </div>
            <div className="muted">
              <strong>Stays on this computer only:</strong> local files,
              automations, passwords, local CLI logins, folder permissions, and
              Local-only, Incognito or Private Vault chats. API keys stay local
              unless you turn on the optional switch after setup.
            </div>
            <div className="muted">
              <strong>Backups:</strong> kept for 30 days on Cloud Sync and Plus,
              or 365 days on Pro. Online data is removed 30 days after a plan
              ends.
            </div>
          </div>
          {localOnlyCount > 0 && (
            <p className="muted" style={{ fontSize: "0.82rem", margin: 0 }}>
              {localOnlyCount} Local-only{" "}
              {localOnlyCount === 1 ? "chat stays" : "chats stay"} strictly on
              this computer and will never be uploaded.
            </p>
          )}
          <div className="backup-actions-row">
            <button
              className="primary-button"
              data-testid="cloud-sync-setup-new"
              disabled={busy}
              onClick={() => void handleSetupNew()}
              type="button"
            >
              {busy ? "Setting up…" : "Create new sync vault"}
            </button>
            <button
              className="secondary-button"
              data-testid="cloud-sync-connect-existing"
              disabled={busy}
              onClick={() => void handleConnectExisting()}
              type="button"
            >
              Connect existing vault
            </button>
            {bridge.createDeviceTransferCode && (
              <button
                className="secondary-button"
                data-testid="cloud-sync-create-transfer-code"
                disabled={busy}
                onClick={() => void handleCreateTransferCode()}
                type="button"
              >
                Create phone transfer code
              </button>
            )}
            {canDeleteCloud && (
              <button
                className="secondary-button"
                data-testid="cloud-sync-delete-cloud"
                disabled={busy}
                onClick={() => void handleDeleteCloudData()}
                type="button"
              >
                Delete all synced cloud data
              </button>
            )}
          </div>
          {pendingSharedVaultAction && (
            <div
              aria-label="Shared vault connectors confirmation"
              className="backup-confirm-bar"
              data-testid="cloud-sync-shared-vault-dialog"
              role="dialog"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.5rem",
                  width: "100%",
                }}
              >
                <strong>
                  Move your connectors and briefings to the new vault? Your
                  other devices will lose access to them.
                </strong>
                <span className="muted" style={{ fontSize: "0.85rem" }}>
                  Choose &ldquo;Move to new vault&rdquo; to bring your cloud
                  connectors and scheduled briefings with you, or &ldquo;Keep on
                  old vault&rdquo; to leave them available for your other
                  devices.
                </span>
                <div className="backup-actions-row">
                  <button
                    className="primary-button"
                    data-testid="cloud-sync-confirm-move"
                    disabled={busy}
                    onClick={() =>
                      void (pendingSharedVaultAction === "setup_new"
                        ? executeSetupNew(true)
                        : executeConnectExisting(true))
                    }
                    type="button"
                  >
                    Move to new vault
                  </button>
                  <button
                    className="secondary-button"
                    data-testid="cloud-sync-confirm-keep"
                    disabled={busy}
                    onClick={() =>
                      void (pendingSharedVaultAction === "setup_new"
                        ? executeSetupNew(false)
                        : executeConnectExisting(false))
                    }
                    type="button"
                  >
                    Keep on old vault
                  </button>
                  <button
                    className="text-button"
                    data-testid="cloud-sync-confirm-cancel"
                    disabled={busy}
                    onClick={() => setPendingSharedVaultAction(null)}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}
          {transferCode && (
            <div
              aria-label="Phone transfer code"
              className="backup-confirm-bar"
              data-testid="cloud-sync-transfer-code-box"
              role="region"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                  width: "100%",
                }}
              >
                <strong>One-time phone transfer code</strong>
                <span className="muted" style={{ fontSize: "0.85rem" }}>
                  Enter this single-use code in the Teyrin app on your iPhone or
                  Android phone to link your plan. Expires{" "}
                  {formatDateTime(
                    new Date(transferCode.expiresAt).toISOString(),
                    "shortly",
                  )}
                  .
                </span>
                <div
                  data-testid="cloud-sync-transfer-code-value"
                  style={{
                    background: "var(--teyrin-surface)",
                    border: "1px solid var(--teyrin-border)",
                    borderRadius: "8px",
                    color: "var(--teyrin-ink)",
                    fontFamily: "monospace",
                    fontSize: "1.05rem",
                    letterSpacing: "0.12em",
                    padding: "0.6rem 0.75rem",
                    userSelect: "all",
                  }}
                >
                  {transferCode.transferCode}
                </div>
                <div className="backup-actions-row">
                  <button
                    className="primary-button"
                    data-testid="cloud-sync-copy-transfer-code"
                    onClick={() => void handleCopyTransferCode()}
                    type="button"
                  >
                    {copiedTransferCode ? "Copied" : "Copy transfer code"}
                  </button>
                  <button
                    className="text-button"
                    data-testid="cloud-sync-dismiss-transfer-code"
                    onClick={() => setTransferCode(null)}
                    type="button"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {(keptOldVaultNotice ||
            (status.leftBehindVaultSummary &&
              (status.leftBehindVaultSummary.connectorCount > 0 ||
                status.leftBehindVaultSummary.briefingCount > 0))) && (
            <div
              className="conn-alert conn-alert--warn"
              data-testid="cloud-sync-left-behind-notice"
              role="status"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                  width: "100%",
                }}
              >
                <strong>
                  Your previous vault&apos;s connectors and briefings stayed
                  behind for your other devices.
                </strong>
                <span>
                  {status.leftBehindVaultSummary &&
                  (status.leftBehindVaultSummary.connectorCount > 0 ||
                    status.leftBehindVaultSummary.briefingCount > 0)
                    ? `${status.leftBehindVaultSummary.connectorCount} ${status.leftBehindVaultSummary.connectorCount === 1 ? "connector" : "connectors"} and ${status.leftBehindVaultSummary.briefingCount} active ${status.leftBehindVaultSummary.briefingCount === 1 ? "briefing" : "briefings"} remain on your old vault.`
                    : "Your connectors and any active briefings remain on your old vault for your other devices."}
                  {pausedOldBriefingsDone
                    ? " Briefings on the old vault have been paused for all devices connected to it."
                    : " Pausing briefings on the old vault switches off scheduled briefings on that vault for all devices still connected to it."}
                </span>
                {bridge.pausePreviousVaultBriefings &&
                  !pausedOldBriefingsDone && (
                    <div className="backup-actions-row">
                      <button
                        className="secondary-button"
                        data-testid="cloud-sync-pause-old-briefings"
                        disabled={busy}
                        onClick={() => void handlePausePreviousVaultBriefings()}
                        type="button"
                      >
                        Pause briefings on old vault
                      </button>
                    </div>
                  )}
              </div>
            </div>
          )}
          {!recoveryKey && status.recoveryKeyBackupPending && (
            <div
              aria-label="Recovery key backup reminder"
              className="backup-confirm-bar"
              data-testid="cloud-sync-auto-backup-banner"
              role="region"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                  width: "100%",
                }}
              >
                <strong>
                  Cloud Sync turned on automatically — save your recovery key
                  somewhere safe
                </strong>
                <span className="muted" style={{ fontSize: "0.85rem" }}>
                  Teyrin never sees or stores this key. Save a copy so you can
                  restore backups or connect another computer later.
                </span>
                <div className="backup-actions-row">
                  <button
                    className="primary-button"
                    data-testid="cloud-sync-auto-reveal-key"
                    disabled={busy}
                    onClick={() => void handleRevealKey()}
                    type="button"
                  >
                    Show &amp; copy recovery key
                  </button>
                  <button
                    className="text-button"
                    data-testid="cloud-sync-auto-dismiss-reminder"
                    disabled={busy}
                    onClick={() => void handleAcknowledgeRecoveryKey()}
                    type="button"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}
          {recoveryKey && (
            <div
              className="backup-confirm-bar"
              data-testid="cloud-sync-recovery-key-box"
              role="region"
              aria-label="Cloud Sync recovery key"
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                  width: "100%",
                }}
              >
                <strong>Save your recovery key somewhere safe</strong>
                <span className="muted" style={{ fontSize: "0.85rem" }}>
                  Enter this key on your other computers to decrypt your synced
                  chats and backups. Teyrin never sees or stores this key on our
                  servers and cannot recover it if lost. Hides automatically
                  after 60s or when you leave this page.
                </span>
                <div
                  data-testid="cloud-sync-recovery-key-value"
                  style={{
                    background: "var(--teyrin-surface)",
                    border: "1px solid var(--teyrin-border)",
                    borderRadius: "8px",
                    fontFamily: "monospace",
                    fontSize: "0.95rem",
                    letterSpacing: "0.04em",
                    padding: "0.6rem 0.75rem",
                    userSelect: "all",
                    wordBreak: "break-all",
                  }}
                >
                  {recoveryKey}
                </div>
                <div className="backup-actions-row">
                  <button
                    className="primary-button"
                    data-testid="cloud-sync-copy-key"
                    onClick={() => void handleCopyRecoveryKey()}
                    type="button"
                  >
                    {copiedKey ? "Copied" : "Copy recovery key"}
                  </button>
                  <button
                    className="text-button"
                    data-testid="cloud-sync-hide-key"
                    onClick={() => {
                      setRecoveryKey(null);
                      setCopiedKey(false);
                    }}
                    type="button"
                  >
                    Hide key
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="backup-preview-box">
            <div className="backup-preview-stats">
              <div className="backup-stat">
                <span className="backup-stat__label">This computer</span>
                <strong className="backup-stat__value">
                  {status.deviceName}
                </strong>
              </div>
              <div className="backup-stat">
                <span className="backup-stat__label">Last synced</span>
                <strong className="backup-stat__value">
                  {formatDateTime(status.lastSyncedAt)}
                </strong>
              </div>
              <div className="backup-stat">
                <span className="backup-stat__label">
                  Last successful backup
                </span>
                <strong className="backup-stat__value">
                  {formatDateTime(
                    status.lastAutoBackupAt,
                    "Runs automatically each day",
                  )}
                </strong>
              </div>
              <div className="backup-stat">
                <span className="backup-stat__label">Oldest restore point</span>
                <strong className="backup-stat__value">
                  {(() => {
                    const liveOldest =
                      backups.length > 0
                        ? [...backups].sort(
                            (a, b) =>
                              Date.parse(a.createdAt) - Date.parse(b.createdAt),
                          )[0]?.createdAt
                        : status.oldestRestorePointAt;
                    return liveOldest
                      ? formatRegionalDate(new Date(liveOldest))
                      : "None yet";
                  })()}
                </strong>
              </div>
              <div className="backup-stat">
                <span className="backup-stat__label">Synced items</span>
                <strong className="backup-stat__value">
                  {status.localCounts.conversations} chats ·{" "}
                  {status.localCounts.projects} projects ·{" "}
                  {status.localCounts.skills} skills
                </strong>
              </div>
            </div>

            {localOnlyCount > 0 && (
              <p className="muted" style={{ fontSize: "0.82rem", margin: 0 }}>
                {localOnlyCount} Local-only{" "}
                {localOnlyCount === 1 ? "chat stays" : "chats stay"} strictly on
                this computer and is never synced or backed up.
              </p>
            )}

            <label
              style={{
                alignItems: "flex-start",
                cursor: "pointer",
                display: "flex",
                fontSize: "0.88rem",
                gap: "8px",
                lineHeight: 1.4,
                whiteSpace: "normal",
                wordBreak: "break-word",
              }}
            >
              <input
                checked={status.syncDeletions !== false}
                data-testid="cloud-sync-deletions-toggle"
                disabled={busy}
                onChange={(event) =>
                  void handleToggleSyncDeletions(event.target.checked)
                }
                style={{ flexShrink: 0, marginTop: "2px" }}
                type="checkbox"
              />
              <span>Sync chat deletions across devices</span>
            </label>

            <label
              style={{
                alignItems: "flex-start",
                cursor: "pointer",
                display: "flex",
                fontSize: "0.88rem",
                gap: "8px",
                lineHeight: 1.4,
                whiteSpace: "normal",
                wordBreak: "break-word",
              }}
            >
              <input
                checked={status.phoneWakeAlerts !== false}
                data-testid="cloud-sync-phone-wake-toggle"
                disabled={busy}
                onChange={(event) =>
                  void handleTogglePhoneWakeAlerts(event.target.checked)
                }
                style={{ flexShrink: 0, marginTop: "2px" }}
                type="checkbox"
              />
              <span>
                Phone wake alerts for approvals &amp; finished runs
                (content-free ping)
              </span>
            </label>

            <div
              data-testid="cloud-sync-provider-keys-box"
              style={{
                border: "1px solid var(--teyrin-border)",
                borderRadius: "8px",
                display: "flex",
                flexDirection: "column",
                gap: "0.45rem",
                padding: "0.65rem 0.75rem",
              }}
            >
              <label
                style={{
                  alignItems: "center",
                  cursor: "pointer",
                  display: "flex",
                  gap: "8px",
                  fontSize: "0.88rem",
                }}
              >
                <input
                  checked={status.syncProviderKeys === true}
                  data-testid="cloud-sync-provider-keys-toggle"
                  disabled={busy}
                  onChange={(event) =>
                    void handleToggleSyncProviderKeys(event.target.checked)
                  }
                  type="checkbox"
                />
                <span>
                  <strong>
                    Sync AI model API keys across devices (optional, off by
                    default)
                  </strong>
                </span>
              </label>
              <p className="muted" style={{ fontSize: "0.82rem", margin: 0 }}>
                Add an OpenAI, Anthropic, Mistral, DeepSeek, Google Gemini or
                OpenRouter key once on this computer and use it automatically on
                your other computers and linked phone. Encrypted on this device
                under a separate vault key derived from your Sync Recovery Key —
                Teyrin servers never see your keys, backups never store them,
                and local CLI logins, OAuth sessions and shell permissions never
                sync. If you lose a device, revoke it below and rotate synced
                keys at your provider.
              </p>
              {status.syncProviderKeys === true && (
                <div
                  style={{
                    alignItems: "center",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "0.4rem",
                  }}
                >
                  <span className="muted" style={{ fontSize: "0.8rem" }}>
                    Synced keys:
                  </span>
                  {status.syncedProviderKeyIds &&
                  status.syncedProviderKeyIds.length > 0 ? (
                    status.syncedProviderKeyIds.map((id) => (
                      <span
                        key={id}
                        className="pill-badge"
                        data-testid={`cloud-sync-key-pill-${id}`}
                        style={{ fontSize: "0.78rem" }}
                      >
                        {id}
                      </span>
                    ))
                  ) : (
                    <span className="muted" style={{ fontSize: "0.8rem" }}>
                      None added yet — add a key in Settings → Models and sync.
                    </span>
                  )}
                  <button
                    className="text-button"
                    data-testid="cloud-sync-remove-keys"
                    disabled={busy}
                    onClick={() => void handleRemoveSyncedProviderKeys()}
                    style={{ fontSize: "0.8rem", marginLeft: "auto" }}
                    type="button"
                  >
                    Remove synced keys from cloud
                  </button>
                </div>
              )}
            </div>

            <div className="backup-actions-row">
              <button
                className="primary-button"
                data-testid="cloud-sync-sync-now"
                disabled={busy}
                onClick={() => void handleSyncNow()}
                type="button"
              >
                {busy ? "Syncing…" : "Sync now"}
              </button>
            </div>

            <div
              data-testid="cloud-sync-link-device"
              style={{
                borderTop: "1px solid var(--teyrin-border)",
                display: "flex",
                flexDirection: "column",
                gap: "0.45rem",
                paddingTop: "0.65rem",
              }}
            >
              <strong style={{ fontSize: "0.9rem" }}>
                Link another device
              </strong>
              <p className="muted" style={{ fontSize: "0.82rem", margin: 0 }}>
                Paired phones can turn on your plan and Cloud Sync in one tap —
                use a transfer code or recovery key only for another computer or
                an unpaired phone.
              </p>
              <div className="backup-actions-row">
                <button
                  className="secondary-button"
                  data-testid="cloud-sync-reveal-key"
                  disabled={busy}
                  onClick={() => void handleRevealKey()}
                  type="button"
                >
                  Show recovery key
                </button>
                {bridge.createDeviceTransferCode && (
                  <button
                    className="secondary-button"
                    data-testid="cloud-sync-create-transfer-code"
                    disabled={busy}
                    onClick={() => void handleCreateTransferCode()}
                    type="button"
                  >
                    Create phone transfer code
                  </button>
                )}
              </div>
            </div>

            {transferCode && transferCode.expiresAt > Date.now() && (
              <div
                aria-label="Phone transfer code"
                className="backup-confirm-bar"
                data-testid="cloud-sync-transfer-code-box"
                role="region"
              >
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.45rem",
                    width: "100%",
                  }}
                >
                  <strong>One-time phone transfer code</strong>
                  <span className="muted" style={{ fontSize: "0.85rem" }}>
                    Enter this single-use code in the Teyrin app on your iPhone
                    or Android phone to link your plan. Expires{" "}
                    {formatDateTime(
                      new Date(transferCode.expiresAt).toISOString(),
                      "shortly",
                    )}
                    .
                  </span>
                  <div
                    data-testid="cloud-sync-transfer-code-value"
                    style={{
                      background: "var(--teyrin-surface)",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "8px",
                      color: "var(--teyrin-ink)",
                      fontFamily: "monospace",
                      fontSize: "1.05rem",
                      letterSpacing: "0.12em",
                      padding: "0.6rem 0.75rem",
                      userSelect: "all",
                    }}
                  >
                    {transferCode.transferCode}
                  </div>
                  <div className="backup-actions-row">
                    <button
                      className="primary-button"
                      data-testid="cloud-sync-copy-transfer-code"
                      onClick={() => void handleCopyTransferCode()}
                      type="button"
                    >
                      {copiedTransferCode ? "Copied" : "Copy transfer code"}
                    </button>
                    <button
                      className="text-button"
                      data-testid="cloud-sync-dismiss-transfer-code"
                      onClick={() => {
                        setTransferCode(null);
                        setCopiedTransferCode(false);
                      }}
                      type="button"
                    >
                      Hide code
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {status.skippedItems.length > 0 && (
            <div className="conn-alert" role="status">
              <strong>
                {status.skippedItems.length}{" "}
                {status.skippedItems.length === 1
                  ? "item stayed"
                  : "items stayed"}{" "}
                local on this computer:
              </strong>
              <ul style={{ margin: "0.35rem 0 0 1.1rem", padding: 0 }}>
                {status.skippedItems.slice(0, 5).map((item) => (
                  <li key={item.id}>
                    <strong>{item.title?.trim() || item.id}</strong>:{" "}
                    {item.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Encrypted Cloud Backups */}
          <div
            data-testid="cloud-sync-backups"
            style={{
              borderTop: "1px solid var(--teyrin-border)",
              display: "flex",
              flexDirection: "column",
              gap: "0.6rem",
              marginTop: "0.75rem",
              paddingTop: "0.85rem",
            }}
          >
            <SettingRow
              detail={
                status.planId === "pro" || status.planId === "business"
                  ? "Automatic encrypted backups kept for up to 365 days while subscribed (30 daily + 12 monthly) plus up to 10 manual snapshots. Covers chats, projects, custom skills, safe personal memories and region settings — not local files, automations or Local-only chats."
                  : "Automatic encrypted daily backups kept for 30 days while subscribed plus up to 5 manual snapshots. Covers chats, projects, custom skills, safe personal memories and region settings — not local files, automations or Local-only chats."
              }
              title="Encrypted cloud backups"
            />
            {(status.lastBackupStatus === "failed" ||
              status.lastBackupStatus === "skipped") &&
              status.lastBackupError && (
                <div
                  className={
                    status.lastBackupStatus === "failed"
                      ? "conn-alert conn-alert--warn"
                      : "conn-alert"
                  }
                  data-testid="cloud-sync-backup-status"
                  role="status"
                >
                  <strong>
                    {status.lastBackupStatus === "failed"
                      ? "Last automatic backup failed (sync unaffected):"
                      : "Last automatic backup skipped:"}
                  </strong>{" "}
                  {status.lastBackupError}
                </div>
              )}
            <div className="backup-actions-row">
              <input
                aria-label="Cloud backup label"
                className="text-input"
                disabled={busy}
                maxLength={100}
                onChange={(event) => setBackupLabel(event.target.value)}
                placeholder="Optional label (e.g. Before travel)"
                value={backupLabel}
              />
              <button
                className="secondary-button"
                data-testid="cloud-sync-create-backup"
                disabled={busy}
                onClick={() => void handleCreateBackup()}
                type="button"
              >
                Create cloud backup
              </button>
            </div>

            {backups.length === 0 ? (
              <p className="route-copy" style={{ margin: 0 }}>
                No cloud backups saved yet.
              </p>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                }}
              >
                {backups.map((snap) => {
                  const isAuto = isAutomaticBackupSnapshot(snap);
                  return (
                    <div
                      key={snap.snapshotId}
                      style={{
                        alignItems: "center",
                        border: "1px solid var(--teyrin-border)",
                        borderRadius: "8px",
                        display: "flex",
                        gap: "0.75rem",
                        justifyContent: "space-between",
                        padding: "0.55rem 0.75rem",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "0.15rem",
                        }}
                      >
                        <div
                          style={{
                            alignItems: "center",
                            display: "flex",
                            flexWrap: "wrap",
                            gap: "0.4rem",
                          }}
                        >
                          <strong>{snap.label}</strong>
                          <span className="pill">
                            {isAuto ? "Automatic" : "Manual"}
                          </span>
                        </div>
                        <span className="muted" style={{ fontSize: "0.82rem" }}>
                          {formatDateTime(snap.createdAt)} · {snap.recordCount}{" "}
                          {snap.recordCount === 1 ? "item" : "items"} · expires{" "}
                          {formatRegionalDate(new Date(snap.expiresAt))}
                        </span>
                      </div>
                      <div style={{ display: "flex", gap: "0.45rem" }}>
                        <button
                          className="secondary-button"
                          data-testid="cloud-sync-restore-backup"
                          disabled={busy}
                          onClick={() => void handleRestoreBackup(snap)}
                          type="button"
                        >
                          Restore
                        </button>
                        {bridge?.deleteBackup && !isAuto && (
                          <button
                            className="text-button"
                            data-testid="cloud-sync-delete-backup"
                            disabled={busy}
                            onClick={() => void handleDeleteBackup(snap)}
                            type="button"
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Connected Devices */}
          <div
            data-testid="cloud-sync-devices"
            style={{
              borderTop: "1px solid var(--teyrin-border)",
              display: "flex",
              flexDirection: "column",
              gap: "0.6rem",
              marginTop: "0.75rem",
              paddingTop: "0.85rem",
            }}
          >
            <SettingRow
              detail="Computers connected to this encrypted sync vault. Revoke a lost or old computer at any time."
              title="Connected computers"
            />
            {devices.length === 0 ? (
              <p className="route-copy" style={{ margin: 0 }}>
                No devices recorded yet. Select Sync now to register this
                computer.
              </p>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.45rem",
                }}
              >
                {devices.map((device) => (
                  <div
                    key={device.deviceId}
                    style={{
                      alignItems: "center",
                      border: "1px solid var(--teyrin-border)",
                      borderRadius: "8px",
                      display: "flex",
                      gap: "0.75rem",
                      justifyContent: "space-between",
                      padding: "0.55rem 0.75rem",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.15rem",
                      }}
                    >
                      <div
                        style={{
                          alignItems: "center",
                          display: "flex",
                          gap: "0.45rem",
                        }}
                      >
                        <strong>{device.name}</strong>
                        <span className="pill">
                          {formatPlatform(device.platform)}
                        </span>
                        {device.isCurrentDevice && (
                          <span className="pill">This computer</span>
                        )}
                        {device.revoked && (
                          <span className="pill">Revoked</span>
                        )}
                      </div>
                      <span className="muted" style={{ fontSize: "0.82rem" }}>
                        Last synced {formatDateTime(device.lastSeenAt)}
                      </span>
                    </div>
                    {!device.isCurrentDevice && !device.revoked && (
                      <button
                        className="secondary-button"
                        data-testid="cloud-sync-revoke-device"
                        disabled={busy}
                        onClick={() => void handleRevokeDevice(device)}
                        type="button"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Turn off / Delete Cloud Data */}
          <div
            style={{
              borderTop: "1px solid var(--teyrin-border)",
              display: "flex",
              flexWrap: "wrap",
              gap: "0.6rem",
              marginTop: "0.75rem",
              paddingTop: "0.85rem",
            }}
          >
            <button
              className="secondary-button"
              data-testid="cloud-sync-disable"
              disabled={busy}
              onClick={() => void handleDisable()}
              type="button"
            >
              Turn off on this computer
            </button>
            <button
              className="secondary-button"
              data-testid="cloud-sync-delete-cloud"
              disabled={busy}
              onClick={() => void handleDeleteCloudData()}
              type="button"
            >
              Delete all synced cloud data
            </button>
          </div>
        </>
      )}

      {(error || status.lastError) && (
        <div className="conn-alert conn-alert--danger" role="alert">
          {error ?? status.lastError}
        </div>
      )}
      {notice && (
        <p className="memory-feedback" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
