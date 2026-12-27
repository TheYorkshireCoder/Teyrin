import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import type * as CloudSyncModule from "@teyrin/cloud-sync" with {
  "resolution-mode": "import",
};
import type { DataClassification, SourceTrust } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import type {
  CloudSyncApplyConversationOptionsV1,
  CloudSyncApplyConversationResultV1,
  CloudSyncConversationMessageV1,
  CloudSyncConversationRecordV1,
  CloudSyncConversationsExportV1,
} from "./founder-runtime-executions.js";
import type { CloudSyncProviderKeyRecordV1 } from "./founder-runtime-providers.js";
import { writePrivateFile } from "./private-files.js";
import type { SkillRecordV1, SkillSaveInputV1 } from "./skills-studio.js";

/**
 * End-to-end encrypted multi-computer Cloud Sync & Cloud Backups runtime.
 *
 * Security invariants:
 * - Recovery key and sync cursor live ONLY in the main process, encrypted with
 *   OS safeStorage (`<userData>/secure/cloud-sync.enc`).
 * - Local-only (`restricted`), Incognito, and Private Vault chats, API
 *   keys/OAuth tokens, local folder paths, and `always_allow` permissions
 *   NEVER leave this computer.
 * - Conflicting offline edits between computers converge deterministically to
 *   one canonical original plus one stable sync copy so nothing is lost and
 *   neither computer loops.
 * - Owners can delete all online synced data at any time, even after turning
 *   sync off or after a subscription ends.
 */
export const SYNC_CHANNEL_FILE = join("dist", "main", "sync-channel.json");

const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const AUTO_BACKUP_LABEL_PREFIX = "Automatic daily backup";
const VAULT_MANIFEST_RECORD_ID = "__vault_manifest__";
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface CloudSyncBackupPolicyV1 {
  readonly dailyAutoLimit: number;
  readonly manualLimit: number;
  readonly monthlyAutoLimit: number;
  readonly retentionDays: number;
}

export function cloudSyncBackupPolicyForPlan(
  planId: CloudSyncPaidLicenceV1["planId"] | undefined,
): CloudSyncBackupPolicyV1 {
  if (planId === "pro" || planId === "business") {
    return {
      dailyAutoLimit: 30,
      manualLimit: 10,
      monthlyAutoLimit: 12,
      retentionDays: 365,
    };
  }
  return {
    dailyAutoLimit: 30,
    manualLimit: 5,
    monthlyAutoLimit: 0,
    retentionDays: 30,
  };
}

const LEGACY_EXACT_AUTO_BACKUP_LABEL =
  /^Automatic daily backup \d{4}-\d{2}-\d{2}$/u;

export function isAutomaticBackupLabel(label: string): boolean {
  return LEGACY_EXACT_AUTO_BACKUP_LABEL.test(label);
}

/**
 * Classifies a backup snapshot independently of user-chosen labels:
 * - Versioned `kind === "automatic"` or `kind === "manual"` is always authoritative.
 * - Legacy snapshots without `kind` are treated as automatic ONLY when their label
 *   matches the exact system-generated dated format (`Automatic daily backup YYYY-MM-DD`);
 *   any ambiguous legacy label (such as `"Automatic daily backup before travel"`) is
 *   preserved safely until the owner deletes it explicitly.
 */
export function classifyBackupSnapshotKind(snapshot: {
  readonly kind?: CloudSyncModule.SyncSnapshotKindV1;
  readonly label: string;
}): "automatic" | "legacy_ambiguous" | "manual" {
  if (snapshot.kind === "automatic") return "automatic";
  if (snapshot.kind === "manual") return "manual";
  if (LEGACY_EXACT_AUTO_BACKUP_LABEL.test(snapshot.label)) return "automatic";
  if (snapshot.label.startsWith(AUTO_BACKUP_LABEL_PREFIX)) {
    return "legacy_ambiguous";
  }
  return "manual";
}

export function isAutomaticBackupSnapshot(snapshot: {
  readonly kind?: CloudSyncModule.SyncSnapshotKindV1;
  readonly label: string;
}): boolean {
  return classifyBackupSnapshotKind(snapshot) === "automatic";
}

/**
 * Grandfather-Father-Son retention planner for automatic encrypted backups.
 *
 * - Manual and legacy-ambiguous snapshots are NEVER pruned here (manual copies
 *   have their own separate limit and editable labels).
 * - Keeps the newest `dailyAutoLimit` automatic daily backups (30).
 * - On Pro (`monthlyAutoLimit = 12`), also keeps the earliest automatic backup
 *   in every calendar month within the `retentionDays` (365-day) window so Day 1
 *   and monthly restore points remain recoverable across the full year.
 * - Always called ONLY AFTER a replacement snapshot has been committed and verified.
 */
export function planAutomaticBackupPruning(
  snapshots: readonly CloudSyncModule.SyncSnapshotSummaryV1[],
  policy: CloudSyncBackupPolicyV1,
  nowMs: number,
  protectedSnapshotId?: string,
): {
  readonly keepIds: ReadonlySet<string>;
  readonly pruneIds: readonly string[];
} {
  const autoSnaps = snapshots
    .filter((s) => isAutomaticBackupSnapshot(s))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const keepIds = new Set<string>();
  if (protectedSnapshotId) {
    keepIds.add(protectedSnapshotId);
  }

  // 1. Keep the newest daily automatic backups.
  for (const snap of autoSnaps.slice(0, policy.dailyAutoLimit)) {
    keepIds.add(snap.snapshotId);
  }

  // 2. For Pro (365-day GFS), keep the earliest automatic backup of each
  // calendar month within the retention window (up to 13 boundary months so
  // Day 1 remains recoverable across the full 365-day rolling year).
  if (policy.monthlyAutoLimit > 0) {
    const windowStartMs = nowMs - policy.retentionDays * DAY_MS;
    const earliestByMonth = new Map<
      string,
      { readonly createdMs: number; readonly snapshotId: string }
    >();
    for (const snap of autoSnaps) {
      const createdMs = Date.parse(snap.createdAt);
      if (!Number.isFinite(createdMs) || createdMs < windowStartMs) continue;
      const monthKey = new Date(createdMs).toISOString().slice(0, 7);
      const prev = earliestByMonth.get(monthKey);
      if (!prev || createdMs < prev.createdMs) {
        earliestByMonth.set(monthKey, {
          createdMs,
          snapshotId: snap.snapshotId,
        });
      }
    }
    const orderedMonths = [...earliestByMonth.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, policy.monthlyAutoLimit + 1);
    for (const [, entry] of orderedMonths) {
      keepIds.add(entry.snapshotId);
    }
  }

  const pruneIds = autoSnaps
    .filter((s) => !keepIds.has(s.snapshotId))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((s) => s.snapshotId);

  return { keepIds, pruneIds };
}

function oldestSnapshotCreatedAt(
  snapshots: readonly CloudSyncModule.SyncSnapshotSummaryV1[],
): string | undefined {
  let oldest: { readonly ms: number; readonly iso: string } | undefined;
  for (const snap of snapshots) {
    const ms = Date.parse(snap.createdAt);
    if (!Number.isFinite(ms)) continue;
    if (!oldest || ms < oldest.ms) {
      oldest = { iso: snap.createdAt, ms };
    }
  }
  return oldest?.iso;
}

export interface SyncChannelV1 {
  readonly schemaVersion: 1;
  readonly serviceUrl: string;
}

export function readSyncChannel(appPath: string): SyncChannelV1 | undefined {
  try {
    const value = JSON.parse(
      readFileSync(join(appPath, SYNC_CHANNEL_FILE), "utf8"),
    ) as Record<string, unknown>;
    const { schemaVersion, serviceUrl } = value;
    if (
      schemaVersion !== 1 ||
      typeof serviceUrl !== "string" ||
      new URL(serviceUrl).protocol !== "https:"
    ) {
      return undefined;
    }
    return { schemaVersion: 1, serviceUrl: new URL(serviceUrl).origin };
  } catch {
    return undefined;
  }
}

/**
 * Deterministic portable project key derived from the project's normalised name
 * so two computers that both have a project with the same name share one sync
 * ID instead of re-uploading each other's local IDs in a loop (Finding #3).
 */
export function canonicalSyncProjectKey(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/\s+/gu, " ");
  return `syncproj_${createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16)}`;
}

export interface CloudSyncProjectRecordV1 {
  readonly archived: boolean;
  readonly id: string;
  readonly instructions: string;
  readonly name: string;
  readonly preferredModelId?: string;
  readonly preferredRouteId?: string;
  readonly updatedAt: string;
}

export interface CloudSyncSkillRecordV1 {
  readonly body: string;
  readonly category: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly inputs: SkillRecordV1["inputs"];
  readonly mode?: SkillRecordV1["mode"];
  readonly name: string;
  readonly requestedTools?: readonly string[];
  readonly scope?: SkillRecordV1["scope"];
  readonly title: string;
}

export interface CloudSyncDataBridgeV1 {
  applyConversation(
    record: CloudSyncConversationRecordV1,
    options?: CloudSyncApplyConversationOptionsV1,
  ): CloudSyncApplyConversationResultV1;
  applyProject(record: CloudSyncProjectRecordV1): {
    readonly changed: boolean;
    readonly localProjectId: string;
  };
  applyProviderKey?(
    record: CloudSyncProviderKeyRecordV1,
    options?: { readonly locallyModified?: boolean },
  ): Promise<{
    readonly changed: boolean;
    readonly keptLocal?: boolean;
  }>;
  applySkill(record: CloudSyncSkillRecordV1): Promise<{
    readonly changed: boolean;
  }>;
  exportConversations(
    projectIds: readonly string[],
  ): CloudSyncConversationsExportV1 | readonly CloudSyncConversationRecordV1[];
  exportProjects(): readonly CloudSyncProjectRecordV1[];
  exportProviderKeys?(): Promise<readonly CloudSyncProviderKeyRecordV1[]>;
  exportSkills(): Promise<readonly CloudSyncSkillRecordV1[]>;
  onDataChanged?(): void;
  onProviderKeysChanged?(): void;
}

export interface CloudSyncPaidLicenceV1 {
  readonly deviceId: string;
  readonly planId: "business" | "cloud_sync" | "pro" | "professional";
  readonly planName: string;
  readonly state: "active" | "grace";
  readonly token: string;
}

export interface CloudSyncDeletionLicenceV1 {
  readonly deviceId: string;
  readonly token: string;
}

export interface CloudSyncRuntimeOptionsV1 {
  readonly channel: SyncChannelV1 | undefined;
  readonly dataBridge: CloudSyncDataBridgeV1;
  readonly deviceName?: string;
  readonly encryption: {
    decryptString(value: Buffer): string;
    encryptString(value: string): Buffer;
  };
  readonly fetcher?: typeof fetch;
  readonly file: string;
  readonly getDeletionLicence?: () => Promise<
    CloudSyncDeletionLicenceV1 | undefined
  >;
  readonly getPaidLicence: () => Promise<CloudSyncPaidLicenceV1 | undefined>;
  readonly now?: () => number;
  readonly platform?: "linux" | "macos" | "windows";
}

export interface CloudSyncSkippedItemV1 {
  readonly id: string;
  readonly reason: string;
  readonly reasonKind?: "local_only" | "other" | "secret" | "size";
  readonly title?: string;
}

export interface CloudSyncStatusViewV1 {
  readonly available: boolean;
  readonly backupPolicy: CloudSyncBackupPolicyV1;
  readonly canDeleteCloudData: boolean;
  readonly cursor: number;
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly enabled: boolean;
  readonly hasPaidPlan: boolean;
  readonly lastAutoBackupAt?: string;
  readonly lastBackupAttemptAt?: string;
  readonly lastBackupError?: string;
  readonly lastBackupStatus?: "failed" | "ok" | "skipped";
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly localCounts: {
    readonly conversations: number;
    readonly localOnlyExcluded: number;
    readonly projects: number;
    readonly skills: number;
  };
  readonly oldestRestorePointAt?: string;
  readonly planId?: CloudSyncPaidLicenceV1["planId"];
  readonly planName?: string;
  readonly schemaVersion: 1;
  readonly serviceUrl?: string;
  readonly skippedItems: readonly CloudSyncSkippedItemV1[];
  readonly syncDeletions: boolean;
  /** Opt-in zero-knowledge sync of approved AI model provider API keys (off by default). */
  readonly syncProviderKeys: boolean;
  /** Provider IDs currently synced (IDs only — raw keys never cross IPC). */
  readonly syncedProviderKeyIds: readonly string[];
  readonly syncing: boolean;
}

export interface CloudSyncPhoneHandoffDataV1 {
  readonly recoveryKey?: string;
  readonly serviceUrl?: string;
  readonly syncEnabled: boolean;
  readonly syncProviderKeys: boolean;
}

export interface CloudSyncRunResultV1 {
  readonly conflicts: number;
  readonly pulled: number;
  readonly pushed: number;
  readonly skipped: readonly CloudSyncSkippedItemV1[];
  readonly status: CloudSyncStatusViewV1;
}

export interface CloudSyncDeviceViewV1 {
  readonly deviceId: string;
  readonly isCurrentDevice: boolean;
  readonly lastSeenAt: string;
  readonly name: string;
  readonly platform: string;
  readonly revoked: boolean;
}

export interface CloudSyncRestoreResultV1 {
  readonly conflicts: number;
  readonly restoredConversations: number;
  readonly restoredProjects: number;
  readonly restoredSkills: number;
}

interface CloudSyncSavedV1 {
  readonly cursor: number;
  readonly enabled: boolean;
  readonly knownSyncedProviderKeys?: Record<string, string>;
  readonly lastAutoBackupAt?: string;
  readonly lastBackupAttemptAt?: string;
  readonly lastBackupError?: string;
  readonly lastBackupStatus?: "failed" | "ok" | "skipped";
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly oldestRestorePointAt?: string;
  readonly projectIdMap: Record<string, string>;
  readonly pushedDigests: Record<string, string>;
  readonly recordRevisions: Record<string, number>;
  readonly recoveryKey?: string;
  readonly schemaVersion: 1;
  readonly skippedItems?: readonly CloudSyncSkippedItemV1[];
  readonly syncDeletions?: boolean;
  readonly syncProviderKeys?: boolean;
}

function defaultPlatform(): "linux" | "macos" | "windows" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function defaultDeviceName(): string {
  const raw = hostname()
    .trim()
    .replace(/\.local$/iu, "");
  return (raw || "My computer").slice(0, 60);
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = stableNormalize(entry);
      }
    }
    return out;
  }
  return value;
}

function digestPayload(payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stableNormalize(payload)))
    .digest("hex");
}

function normalizeRecoveryKeyInput(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/gu, "");
}

function normalizeExportedConversations(
  raw:
    CloudSyncConversationsExportV1 | readonly CloudSyncConversationRecordV1[],
): CloudSyncConversationsExportV1 {
  if (Array.isArray(raw)) {
    return {
      conversations: raw,
      deletions: [],
      skippedLocalOnly: [],
    };
  }
  return raw as CloudSyncConversationsExportV1;
}

function parseSensitivity(value: unknown): DataClassification | undefined {
  if (
    value === "public" ||
    value === "internal" ||
    value === "confidential" ||
    value === "restricted"
  ) {
    return value;
  }
  return undefined;
}

function parseSourceTrust(value: unknown): SourceTrust | undefined {
  if (value === "user" || value === "verified" || value === "external") {
    return value;
  }
  return undefined;
}

export class CloudSyncRuntime {
  readonly #cloudSync: typeof CloudSyncModule;
  readonly #deviceName: string;
  readonly #now: () => number;
  readonly #options: CloudSyncRuntimeOptionsV1;
  readonly #platform: "linux" | "macos" | "windows";
  #queue: Promise<unknown> = Promise.resolve();
  #syncing = false;

  private constructor(
    options: CloudSyncRuntimeOptionsV1,
    cloudSync: typeof CloudSyncModule,
  ) {
    this.#options = options;
    this.#cloudSync = cloudSync;
    this.#now = options.now ?? Date.now;
    this.#deviceName = (
      options.deviceName?.trim() || defaultDeviceName()
    ).slice(0, 60);
    this.#platform = options.platform ?? defaultPlatform();
  }

  public static async create(
    options: CloudSyncRuntimeOptionsV1,
  ): Promise<CloudSyncRuntime> {
    return new CloudSyncRuntime(options, await import("@teyrin/cloud-sync"));
  }

  public get available(): boolean {
    return this.#options.channel !== undefined;
  }

  public status(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => this.#buildStatus(await this.#load()));
  }

  public setupNewVault(): Promise<{
    readonly recoveryKey: string;
    readonly status: CloudSyncStatusViewV1;
    readonly syncResult: CloudSyncRunResultV1;
  }> {
    return this.#inTurn(async () => {
      const channel = this.#requireChannel();
      const paid = await this.#requirePaidLicence();
      const recoveryKey = this.#cloudSync.generateSyncRecoveryKey();
      const keys = this.#cloudSync.deriveSyncKeys(recoveryKey);
      const client = new this.#cloudSync.SyncClientV1({
        baseUrl: channel.serviceUrl,
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        keys,
        licenceToken: paid.token,
        platform: this.#platform,
      });

      // Push an encrypted vault manifest first so another computer can verify
      // this vault genuinely exists before connecting (Finding #6).
      const nowIso = new Date(this.#now()).toISOString();
      const manifestPayload = { createdAt: nowIso, version: 1 };
      await client.push([
        {
          id: VAULT_MANIFEST_RECORD_ID,
          kind: "vault_manifest",
          payload: manifestPayload,
          revision: 1,
          updatedAt: nowIso,
        },
      ]);

      const initial: CloudSyncSavedV1 = {
        cursor: 0,
        enabled: true,
        projectIdMap: {},
        pushedDigests: {
          [`vault_manifest:${VAULT_MANIFEST_RECORD_ID}`]:
            digestPayload(manifestPayload),
        },
        recordRevisions: {
          [`vault_manifest:${VAULT_MANIFEST_RECORD_ID}`]: 1,
        },
        recoveryKey,
        schemaVersion: 1,
        syncDeletions: true,
      };
      await this.#save(initial);
      const syncResult = await this.#syncUnlocked(initial);
      return {
        recoveryKey,
        status: syncResult.status,
        syncResult,
      };
    });
  }

  public connectExistingVault(rawRecoveryKey: string): Promise<{
    readonly status: CloudSyncStatusViewV1;
    readonly syncResult: CloudSyncRunResultV1;
  }> {
    return this.#inTurn(async () => {
      const channel = this.#requireChannel();
      const paid = await this.#requirePaidLicence();
      const recoveryKey = normalizeRecoveryKeyInput(rawRecoveryKey);
      // Enforces format AND 4-char SHA-256 checksum (Finding #6).
      const keys = this.#cloudSync.deriveSyncKeys(recoveryKey);

      // Probe the remote vault BEFORE saving the key or uploading anything so a
      // mistyped or non-existent vault key never creates a second empty vault.
      const probeClient = new this.#cloudSync.SyncClientV1({
        baseUrl: channel.serviceUrl,
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        keys,
        licenceToken: paid.token,
        platform: this.#platform,
      });
      const [probePull, probeSnapshots] = await Promise.all([
        probeClient.pull(0),
        probeClient.listSnapshots(),
      ]);
      if (probePull.records.length === 0 && probeSnapshots.length === 0) {
        throw new Error(
          "No sync vault found for this recovery key. Check that you entered the exact key from your first computer, or choose Create new sync vault instead.",
        );
      }

      const initial: CloudSyncSavedV1 = {
        cursor: 0,
        enabled: true,
        projectIdMap: {},
        pushedDigests: {},
        recordRevisions: {},
        recoveryKey,
        schemaVersion: 1,
        syncDeletions: true,
      };
      await this.#save(initial);
      const syncResult = await this.#syncUnlocked(initial);
      return {
        status: syncResult.status,
        syncResult,
      };
    });
  }

  public revealRecoveryKey(): Promise<{ readonly recoveryKey: string }> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) {
        throw new Error("Cloud Sync is not turned on for this computer.");
      }
      return { recoveryKey: saved.recoveryKey };
    });
  }

  public setSyncDeletions(enabled: boolean): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const next: CloudSyncSavedV1 = {
        ...saved,
        syncDeletions: enabled,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  /**
   * Explicitly enables or disables opt-in zero-knowledge syncing of approved AI
   * model provider API keys across devices. When enabled, triggers a full pull
   * from cursor 0 so keys already uploaded by another device are retrieved
   * immediately while pushing this computer's keys.
   */
  public setSyncProviderKeys(enabled: boolean): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) {
        throw new Error(
          "Turn on Cloud Sync first before syncing model API keys.",
        );
      }
      const next: CloudSyncSavedV1 = {
        ...saved,
        // Reset cursor to 0 on opt-in so previously-ignored key vault envelopes
        // from earlier syncs on other devices are pulled immediately.
        ...(enabled && saved.syncProviderKeys !== true ? { cursor: 0 } : {}),
        syncProviderKeys: enabled,
      };
      await this.#save(next);
      if (enabled) {
        const res = await this.#syncUnlocked(next);
        return res.status;
      }
      return this.#buildStatus(next);
    });
  }

  /**
   * Turns off Encrypted API Key Sync on this computer and pushes deletion
   * tombstones for synced provider key envelopes in the cloud vault while
   * keeping all local API keys untouched.
   */
  public removeSyncedProviderKeysFromCloud(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) {
        return this.#buildStatus(saved);
      }
      const { client } = await this.#makeClient(saved);
      const localKeys =
        (await this.#options.dataBridge.exportProviderKeys?.()) ?? [];
      const providerIds = new Set<string>([
        ...Object.keys(saved.knownSyncedProviderKeys ?? {}),
        ...localKeys.map((k) => k.providerId),
      ]);
      // Also inspect remote vault for any provider_key_vault entries uploaded by other devices.
      const pulled = await client.pull(0);
      const recordRevisions = { ...saved.recordRevisions };
      for (const rec of pulled.records) {
        if (rec.kind !== "provider_key_vault") continue;
        const pid = rec.payload["providerId"];
        if (typeof pid === "string") providerIds.add(pid);
        const key = `${rec.kind}:${rec.id}`;
        recordRevisions[key] = Math.max(
          recordRevisions[key] ?? 0,
          rec.revision,
        );
      }
      const nowIso = new Date(this.#now()).toISOString();
      const tombstones: CloudSyncModule.SyncPlaintextRecordV1[] = [];
      for (const providerId of providerIds) {
        if (
          !this.#cloudSync.ALLOWED_VAULT_PROVIDER_IDS.has(
            providerId as CloudSyncModule.VaultProviderIdV1,
          )
        ) {
          continue;
        }
        const id = `provider_key_${providerId}`;
        const key = `provider_key_vault:${id}`;
        const nextRev = (recordRevisions[key] ?? 0) + 1;
        recordRevisions[key] = nextRev;
        tombstones.push({
          deleted: true,
          id,
          kind: "provider_key_vault",
          payload: {
            deleted: true,
            deletedAt: nowIso,
            providerId,
            schemaVersion: 1,
            updatedAt: nowIso,
          },
          revision: nextRev,
          updatedAt: nowIso,
        });
      }
      if (tombstones.length > 0) {
        await client.push(tombstones);
      }
      const pushedDigests = { ...saved.pushedDigests };
      for (const key of Object.keys(pushedDigests)) {
        if (key.startsWith("provider_key_vault:")) {
          delete pushedDigests[key];
        }
      }
      const next: CloudSyncSavedV1 = {
        ...saved,
        knownSyncedProviderKeys: {},
        pushedDigests,
        recordRevisions,
        syncProviderKeys: false,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  /**
   * Main-process-only helper for native-confirmed one-tap phone handoff over
   * the TLS-pinned companion link. Never exposed to the desktop renderer.
   */
  public exportPhoneHandoffData(): Promise<CloudSyncPhoneHandoffDataV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      return {
        ...(saved.enabled && saved.recoveryKey
          ? { recoveryKey: saved.recoveryKey }
          : {}),
        ...(this.#options.channel
          ? { serviceUrl: this.#options.channel.serviceUrl }
          : {}),
        syncEnabled: saved.enabled && Boolean(saved.recoveryKey),
        syncProviderKeys: saved.syncProviderKeys === true,
      };
    });
  }

  public syncNow(): Promise<CloudSyncRunResultV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) {
        throw new Error("Turn on Cloud Sync first.");
      }
      return this.#syncUnlocked(saved);
    });
  }

  /** Silent background sync: returns undefined if disabled, unpaired, or offline. */
  public async syncIfEnabled(): Promise<CloudSyncRunResultV1 | undefined> {
    if (!this.#options.channel) return undefined;
    try {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) return undefined;
      const paid = await this.#options.getPaidLicence();
      if (!paid) return undefined;
      return await this.#inTurn(async () => {
        const current = await this.#load();
        if (!current.enabled || !current.recoveryKey) return undefined;
        return this.#syncUnlocked(current);
      });
    } catch {
      return undefined;
    }
  }

  public createBackup(
    label?: string,
  ): Promise<CloudSyncModule.SyncSnapshotSummaryV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const { client, paid } = await this.#makeClient(saved);
      const policy = cloudSyncBackupPolicyForPlan(paid.planId);
      const existingSnaps = await client.listSnapshots();
      const manualSnaps = existingSnaps.filter(
        (s) => classifyBackupSnapshotKind(s) === "manual",
      );
      if (manualSnaps.length >= policy.manualLimit) {
        throw new Error(
          `You have reached your manual backup limit (${manualSnaps.length}/${policy.manualLimit}). Delete an older manual backup to create a new one — your automatic daily backups are kept separate and unaffected.`,
        );
      }
      const { records } = await this.#collectAllLocalRecords(
        saved.recordRevisions,
        { includeDeletions: false },
      );
      const cleanLabel =
        label?.trim().slice(0, 100) ||
        `Backup ${new Date(this.#now()).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      const created = await client.createSnapshot(cleanLabel, records, {
        kind: "manual",
      });
      const allSnaps = [...existingSnaps, created];
      const oldest = oldestSnapshotCreatedAt(allSnaps);
      await this.#save({
        ...saved,
        ...(oldest ? { oldestRestorePointAt: oldest } : {}),
      });
      return created;
    });
  }

  public deleteBackup(snapshotId: string): Promise<void> {
    return this.#inTurn(async () => {
      const cleanId = snapshotId.trim();
      if (!cleanId || cleanId.length > 120) {
        throw new Error("Select a valid cloud backup to delete.");
      }
      const saved = await this.#load();
      const { client } = await this.#makeClient(saved);
      await client.deleteSnapshot(cleanId);
      const remaining = await client.listSnapshots().catch(() => undefined);
      if (remaining) {
        const oldest = oldestSnapshotCreatedAt(remaining);
        const nextSaved: CloudSyncSavedV1 = {
          cursor: saved.cursor,
          enabled: saved.enabled,
          ...(saved.lastAutoBackupAt
            ? { lastAutoBackupAt: saved.lastAutoBackupAt }
            : {}),
          ...(saved.lastBackupAttemptAt
            ? { lastBackupAttemptAt: saved.lastBackupAttemptAt }
            : {}),
          ...(saved.lastBackupError
            ? { lastBackupError: saved.lastBackupError }
            : {}),
          ...(saved.lastBackupStatus
            ? { lastBackupStatus: saved.lastBackupStatus }
            : {}),
          ...(saved.lastError ? { lastError: saved.lastError } : {}),
          ...(saved.lastSyncedAt ? { lastSyncedAt: saved.lastSyncedAt } : {}),
          ...(oldest ? { oldestRestorePointAt: oldest } : {}),
          projectIdMap: saved.projectIdMap,
          pushedDigests: saved.pushedDigests,
          recordRevisions: saved.recordRevisions,
          ...(saved.recoveryKey ? { recoveryKey: saved.recoveryKey } : {}),
          schemaVersion: 1,
          ...(saved.skippedItems ? { skippedItems: saved.skippedItems } : {}),
          syncDeletions: saved.syncDeletions,
          ...(saved.knownSyncedProviderKeys
            ? { knownSyncedProviderKeys: saved.knownSyncedProviderKeys }
            : {}),
          ...(saved.syncProviderKeys !== undefined
            ? { syncProviderKeys: saved.syncProviderKeys }
            : {}),
        };
        await this.#save(nextSaved);
      }
    });
  }

  public listBackups(): Promise<
    readonly CloudSyncModule.SyncSnapshotSummaryV1[]
  > {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const { client } = await this.#makeClient(saved);
      const snaps = await client.listSnapshots();
      const oldest = oldestSnapshotCreatedAt(snaps);
      if (oldest !== saved.oldestRestorePointAt) {
        const nextSaved: CloudSyncSavedV1 = {
          cursor: saved.cursor,
          enabled: saved.enabled,
          ...(saved.lastAutoBackupAt
            ? { lastAutoBackupAt: saved.lastAutoBackupAt }
            : {}),
          ...(saved.lastBackupAttemptAt
            ? { lastBackupAttemptAt: saved.lastBackupAttemptAt }
            : {}),
          ...(saved.lastBackupError
            ? { lastBackupError: saved.lastBackupError }
            : {}),
          ...(saved.lastBackupStatus
            ? { lastBackupStatus: saved.lastBackupStatus }
            : {}),
          ...(saved.lastError ? { lastError: saved.lastError } : {}),
          ...(saved.lastSyncedAt ? { lastSyncedAt: saved.lastSyncedAt } : {}),
          ...(oldest ? { oldestRestorePointAt: oldest } : {}),
          projectIdMap: saved.projectIdMap,
          pushedDigests: saved.pushedDigests,
          recordRevisions: saved.recordRevisions,
          ...(saved.recoveryKey ? { recoveryKey: saved.recoveryKey } : {}),
          schemaVersion: 1,
          ...(saved.skippedItems ? { skippedItems: saved.skippedItems } : {}),
          syncDeletions: saved.syncDeletions,
          ...(saved.knownSyncedProviderKeys
            ? { knownSyncedProviderKeys: saved.knownSyncedProviderKeys }
            : {}),
          ...(saved.syncProviderKeys !== undefined
            ? { syncProviderKeys: saved.syncProviderKeys }
            : {}),
        };
        await this.#save(nextSaved).catch(() => undefined);
      }
      return snaps;
    });
  }

  public restoreBackup(snapshotId: string): Promise<CloudSyncRestoreResultV1> {
    return this.#inTurn(async () => {
      const cleanId = snapshotId.trim();
      if (!cleanId || cleanId.length > 120) {
        throw new Error("Select a valid cloud backup to restore.");
      }
      const saved = await this.#load();
      const { client } = await this.#makeClient(saved);
      const records = await client.restoreSnapshot(cleanId);
      const projectIdMap = this.#seedProjectIdMap(saved.projectIdMap);
      const applied = await this.#applyRecords(records, projectIdMap, {
        applyRemoteDeletions: false,
        mode: "restore",
      });
      await this.#save({ ...saved, projectIdMap });
      if (applied.dataChanged) {
        this.#options.dataBridge.onDataChanged?.();
      }
      return {
        conflicts: applied.conflicts,
        restoredConversations: applied.conversations,
        restoredProjects: applied.projects,
        restoredSkills: applied.skills,
      };
    });
  }

  public listDevices(): Promise<readonly CloudSyncDeviceViewV1[]> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const { client, paid } = await this.#makeClient(saved);
      const devices = await client.listDevices();
      return devices.map((device) => ({
        ...device,
        isCurrentDevice: device.deviceId === paid.deviceId,
      }));
    });
  }

  public revokeDevice(
    deviceId: string,
  ): Promise<readonly CloudSyncDeviceViewV1[]> {
    return this.#inTurn(async () => {
      const cleanId = deviceId.trim();
      if (!cleanId || cleanId.length > 80) {
        throw new Error("Choose a valid device to revoke.");
      }
      const saved = await this.#load();
      const { client, paid } = await this.#makeClient(saved);
      await client.revokeDevice(cleanId);
      const devices = await client.listDevices();
      return devices.map((device) => ({
        ...device,
        isCurrentDevice: device.deviceId === paid.deviceId,
      }));
    });
  }

  public disableOnThisComputer(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const cleared = this.#emptySaved();
      await this.#save(cleared);
      return this.#buildStatus(cleared);
    });
  }

  /**
   * Deletes all encrypted records, backups and device registrations on the sync
   * server. Works even when Cloud Sync is turned off on this computer OR after
   * a paid plan has ended (Finding #7).
   */
  public deleteAllCloudData(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const channel = this.#requireChannel();
      const licence =
        (await this.#options.getDeletionLicence?.()) ??
        (await this.#options.getPaidLicence());
      if (!licence) {
        throw new Error(
          "No subscription licence was found on this computer to authenticate cloud deletion.",
        );
      }
      const fetcher = this.#options.fetcher ?? fetch;
      const res = await fetcher(`${channel.serviceUrl}/v1/sync/data`, {
        headers: {
          Authorization: `Bearer ${licence.token}`,
          "Content-Type": "application/json",
          "X-Teyrin-Device-Name": this.#deviceName,
          "X-Teyrin-Platform": this.#platform,
        },
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`Synced data deletion failed (${res.status}).`);
      }
      const cleared = this.#emptySaved();
      await this.#save(cleared);
      return this.#buildStatus(cleared);
    });
  }

  async #syncUnlocked(saved: CloudSyncSavedV1): Promise<CloudSyncRunResultV1> {
    this.#syncing = true;
    try {
      const { client, paid } = await this.#makeClient(saved);
      const projectIdMap = this.#seedProjectIdMap(saved.projectIdMap);
      const pushedDigests = { ...saved.pushedDigests };
      const recordRevisions = { ...saved.recordRevisions };
      const applyRemoteDeletions = saved.syncDeletions !== false;
      const syncProviderKeys = saved.syncProviderKeys === true;
      const knownSyncedProviderKeys: Record<string, string> = {
        ...(saved.knownSyncedProviderKeys ?? {}),
      };

      // 1. Pull remote encrypted updates since our last pull cursor.
      const pullRes = await client.pull(saved.cursor);
      const applied = await this.#applyRecords(pullRes.records, projectIdMap, {
        applyRemoteDeletions,
        knownRecordRevisions: recordRevisions,
        knownSyncedProviderKeys,
        mode: "sync",
        syncProviderKeys,
      });

      // Record digests of pulled records that now match local state so we never
      // bounce unchanged data back. Skip records where local won a clash so the
      // winning local branch is still pushed if not yet uploaded.
      for (const rec of pullRes.records) {
        if (rec.kind === "provider_key_vault" && !syncProviderKeys) {
          continue;
        }
        const key = `${rec.kind}:${rec.id}`;
        recordRevisions[key] = Math.max(
          recordRevisions[key] ?? 0,
          rec.revision,
        );
        if (!applied.keptLocalKeys.has(key)) {
          pushedDigests[key] = digestPayload(rec.payload);
        }
        if (rec.kind === "provider_key_vault") {
          const pid = rec.payload["providerId"];
          if (typeof pid === "string") {
            if (rec.deleted === true || rec.payload["deleted"] === true) {
              if (!applied.keptLocalKeys.has(key)) {
                delete knownSyncedProviderKeys[pid];
              }
            } else if (typeof rec.payload["apiKey"] === "string") {
              knownSyncedProviderKeys[pid] = createHash("sha256")
                .update(rec.payload["apiKey"].trim())
                .digest("hex");
            }
          }
        }
      }

      // 2. Collect local records and push only new or modified items.
      const { records: localRecords } = await this.#collectAllLocalRecords(
        recordRevisions,
        {
          includeDeletions: applyRemoteDeletions,
          includeProviderKeys: syncProviderKeys,
          knownSyncedProviderKeys,
        },
      );
      const toPush: CloudSyncModule.SyncPlaintextRecordV1[] = [];
      const pendingDigests = new Map<
        string,
        { readonly digest: string; readonly revision: number }
      >();

      for (const rec of localRecords) {
        const key = `${rec.kind}:${rec.id}`;
        const digest = digestPayload(rec.payload);
        if (pushedDigests[key] === digest) continue;
        const nextRev = (recordRevisions[key] ?? 0) + 1;
        toPush.push({ ...rec, revision: nextRev });
        pendingDigests.set(rec.id, { digest, revision: nextRev });
      }

      const pushRes =
        toPush.length > 0
          ? await client.push(toPush)
          : { accepted: 0, cursor: 0, skipped: [] as CloudSyncSkippedItemV1[] };

      const skippedIds = new Set((pushRes.skipped ?? []).map((s) => s.id));
      for (const rec of toPush) {
        if (skippedIds.has(rec.id)) continue;
        const info = pendingDigests.get(rec.id);
        if (!info) continue;
        const key = `${rec.kind}:${rec.id}`;
        pushedDigests[key] = info.digest;
        recordRevisions[key] = info.revision;
        if (rec.kind === "provider_key_vault") {
          const pid = rec.payload["providerId"];
          if (typeof pid === "string") {
            if (rec.deleted === true || rec.payload["deleted"] === true) {
              delete knownSyncedProviderKeys[pid];
            } else if (typeof rec.payload["apiKey"] === "string") {
              knownSyncedProviderKeys[pid] = createHash("sha256")
                .update(rec.payload["apiKey"].trim())
                .digest("hex");
            }
          }
        }
      }

      // Finding #5: Advance the pull cursor ONLY as far as what we actually
      // pulled — NEVER to `pushRes.cursor` — so concurrent uploads from another
      // computer landing between pull and push are never skipped!
      const nextCursor = Math.max(saved.cursor, pullRes.nextCursor);

      // Automatic encrypted backup with strict commit-before-prune and
      // Grandfather-Father-Son retention (30 daily on Cloud Sync/Plus;
      // 30 daily + 12 monthly across 365 days on Pro). Manual snapshots occupy
      // their own separate slots and are never pruned by automatic rotation.
      const backupPolicy = cloudSyncBackupPolicyForPlan(paid.planId);
      let lastAutoBackupAt = saved.lastAutoBackupAt;
      let lastBackupStatus = saved.lastBackupStatus;
      let lastBackupError = saved.lastBackupError;
      let lastBackupAttemptAt = saved.lastBackupAttemptAt;
      let oldestRestorePointAt = saved.oldestRestorePointAt;
      const nowMs = this.#now();
      const nowIso = new Date(nowMs).toISOString();
      const autoBackupDue =
        !lastAutoBackupAt ||
        !Number.isFinite(Date.parse(lastAutoBackupAt)) ||
        nowMs - Date.parse(lastAutoBackupAt) >= AUTO_BACKUP_INTERVAL_MS;
      if (autoBackupDue) {
        lastBackupAttemptAt = nowIso;
        const backupCollection = await this.#collectAllLocalRecords(
          recordRevisions,
          { includeDeletions: false },
        );
        if (backupCollection.records.length === 0) {
          lastBackupStatus = "skipped";
          lastBackupError =
            "Skipped — no syncable chats, projects or skills to back up (Local-only chats stay on this computer).";
        } else {
          try {
            const existingSnaps = await client.listSnapshots();
            const recentAuto = existingSnaps
              .filter(
                (s) =>
                  isAutomaticBackupSnapshot(s) &&
                  Number.isFinite(Date.parse(s.createdAt)) &&
                  nowMs - Date.parse(s.createdAt) < AUTO_BACKUP_INTERVAL_MS,
              )
              .sort(
                (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
              )[0];
            if (recentAuto) {
              // Another synced computer already saved today's automatic backup.
              lastAutoBackupAt = recentAuto.createdAt;
              lastBackupStatus = "ok";
              lastBackupError = undefined;
              oldestRestorePointAt = oldestSnapshotCreatedAt(existingSnaps);
            } else {
              // 1. Commit the replacement snapshot FIRST (never prune before commit!).
              const dateStamp = nowIso.slice(0, 10);
              const created = await client.createSnapshot(
                `${AUTO_BACKUP_LABEL_PREFIX} ${dateStamp}`,
                backupCollection.records,
                { kind: "automatic" },
              );
              // 2. Verify the new snapshot is stored & visible before pruning anything.
              const afterSnaps = await client.listSnapshots();
              const verified = afterSnaps.some(
                (s) => s.snapshotId === created.snapshotId,
              );
              if (!verified) {
                throw new Error(
                  "Automatic backup could not be verified after upload; previous backups were kept intact.",
                );
              }
              // 3. Only now prune excess automatic snapshots outside the GFS schedule.
              const { pruneIds } = planAutomaticBackupPruning(
                afterSnaps,
                backupPolicy,
                nowMs,
                created.snapshotId,
              );
              const deletedIds = new Set<string>();
              for (const pruneId of pruneIds) {
                if (pruneId === created.snapshotId) continue;
                try {
                  await client.deleteSnapshot(pruneId);
                  deletedIds.add(pruneId);
                } catch {
                  // Keeping an extra backup copy is always safer than failing rotation.
                }
              }
              const remainingSnaps = afterSnaps.filter(
                (s) => !deletedIds.has(s.snapshotId),
              );
              lastAutoBackupAt = created.createdAt;
              lastBackupStatus = "ok";
              lastBackupError = undefined;
              oldestRestorePointAt = oldestSnapshotCreatedAt(remainingSnaps);
            }
          } catch (backupErr) {
            // Automatic backup failure is non-fatal to normal sync, never deletes
            // any existing restore point, and surfaces separately from sync status.
            lastBackupStatus = "failed";
            lastBackupError =
              backupErr instanceof Error
                ? backupErr.message
                : "Automatic cloud backup failed; previous restore points were kept.";
          }
        }
      }

      const skippedItems = (pushRes.skipped ?? []).slice(0, 50);
      const nextSaved: CloudSyncSavedV1 = {
        cursor: nextCursor,
        enabled: true,
        knownSyncedProviderKeys,
        ...(lastAutoBackupAt ? { lastAutoBackupAt } : {}),
        ...(lastBackupAttemptAt ? { lastBackupAttemptAt } : {}),
        ...(lastBackupError ? { lastBackupError } : {}),
        ...(lastBackupStatus ? { lastBackupStatus } : {}),
        lastSyncedAt: nowIso,
        ...(oldestRestorePointAt ? { oldestRestorePointAt } : {}),
        projectIdMap,
        pushedDigests,
        recordRevisions,
        ...(saved.recoveryKey ? { recoveryKey: saved.recoveryKey } : {}),
        schemaVersion: 1,
        ...(skippedItems.length > 0 ? { skippedItems } : {}),
        syncDeletions: applyRemoteDeletions,
        syncProviderKeys,
      };
      await this.#save(nextSaved);

      if (applied.dataChanged) {
        this.#options.dataBridge.onDataChanged?.();
      }
      if (applied.providerKeys > 0) {
        this.#options.dataBridge.onProviderKeysChanged?.();
      }

      const status = await this.#buildStatus(nextSaved);
      return {
        conflicts: applied.conflicts,
        pulled:
          applied.conversations +
          applied.deletedConversations +
          applied.projects +
          applied.skills +
          applied.providerKeys,
        pushed: pushRes.accepted,
        skipped: skippedItems,
        status,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Cloud Sync failed.";
      await this.#save({ ...saved, lastError: message }).catch(() => undefined);
      throw error;
    } finally {
      this.#syncing = false;
    }
  }

  #seedProjectIdMap(
    existing: Readonly<Record<string, string>>,
  ): Record<string, string> {
    const map: Record<string, string> = { ...existing };
    try {
      for (const project of this.#options.dataBridge.exportProjects()) {
        map[project.id] = project.id;
        map[canonicalSyncProjectKey(project.name)] = project.id;
      }
    } catch {
      // Non-fatal
    }
    return map;
  }

  async #applyRecords(
    records: readonly CloudSyncModule.SyncPlaintextRecordV1[],
    projectIdMap: Record<string, string>,
    options: CloudSyncApplyConversationOptionsV1 & {
      readonly knownRecordRevisions?: Readonly<Record<string, number>>;
      readonly knownSyncedProviderKeys?: Readonly<Record<string, string>>;
      readonly syncProviderKeys?: boolean;
    },
  ): Promise<{
    readonly conflicts: number;
    readonly conversations: number;
    readonly dataChanged: boolean;
    readonly deletedConversations: number;
    readonly keptLocalKeys: ReadonlySet<string>;
    readonly projects: number;
    readonly providerKeys: number;
    readonly skills: number;
  }> {
    let projectsApplied = 0;
    let conversationsApplied = 0;
    let deletedConversations = 0;
    let skillsApplied = 0;
    let providerKeysApplied = 0;
    let conflicts = 0;
    let dataChanged = false;
    const keptLocalKeys = new Set<string>();

    // 1. Projects first so synced conversations resolve into the right local project.
    for (const rec of records) {
      if (rec.kind !== "project") continue;
      try {
        const p = rec.payload;
        const name = typeof p["name"] === "string" ? p["name"].trim() : "";
        if (!name) continue;
        const projectRecord: CloudSyncProjectRecordV1 = {
          archived: p["archived"] === true,
          id: rec.id,
          instructions:
            typeof p["instructions"] === "string" ? p["instructions"] : "",
          name,
          ...(typeof p["preferredModelId"] === "string"
            ? { preferredModelId: p["preferredModelId"] }
            : {}),
          ...(typeof p["preferredRouteId"] === "string"
            ? { preferredRouteId: p["preferredRouteId"] }
            : {}),
          updatedAt: rec.updatedAt,
        };
        const result = this.#options.dataBridge.applyProject(projectRecord);
        projectIdMap[rec.id] = result.localProjectId;
        projectIdMap[canonicalSyncProjectKey(name)] = result.localProjectId;
        if (result.changed) {
          projectsApplied += 1;
          dataChanged = true;
        }
      } catch {
        // Isolate per-record failures so one bad record never blocks sync.
      }
    }

    // 2. Conversations & deletion tombstones (per-record try/catch for Finding #2).
    for (const rec of records) {
      if (rec.kind !== "conversation_delta") continue;
      try {
        const p = rec.payload;
        const remoteProjectId =
          typeof p["projectId"] === "string" ? p["projectId"] : null;
        const mappedProjectId =
          remoteProjectId && projectIdMap[remoteProjectId]
            ? projectIdMap[remoteProjectId]
            : remoteProjectId;

        if (rec.deleted === true || p["deleted"] === true) {
          const delResult = this.#options.dataBridge.applyConversation(
            {
              archived: false,
              deleted: true,
              deletedAt:
                typeof p["deletedAt"] === "string"
                  ? p["deletedAt"]
                  : rec.updatedAt,
              id: rec.id,
              messages: [],
              pinned: false,
              projectId: mappedProjectId,
              title: "",
              updatedAt: rec.updatedAt,
            },
            options,
          );
          if (delResult.action === "deleted") {
            deletedConversations += 1;
            dataChanged = true;
          }
          continue;
        }

        const rawMessages = Array.isArray(p["messages"]) ? p["messages"] : [];
        const messages: CloudSyncConversationMessageV1[] = [];
        for (const m of rawMessages) {
          if (!m || typeof m !== "object") continue;
          const entry = m as Record<string, unknown>;
          if (
            (entry["role"] === "user" || entry["role"] === "assistant") &&
            typeof entry["content"] === "string"
          ) {
            const sensitivity = parseSensitivity(entry["sensitivity"]);
            const sourceTrust = parseSourceTrust(entry["sourceTrust"]);
            messages.push({
              content: entry["content"],
              role: entry["role"],
              ...(sensitivity ? { sensitivity } : {}),
              ...(sourceTrust ? { sourceTrust } : {}),
            });
          }
        }
        if (messages.length === 0) continue;

        const convResult = this.#options.dataBridge.applyConversation(
          {
            archived: p["archived"] === true,
            id: rec.id,
            messages,
            ...(typeof p["metadataUpdatedAt"] === "string"
              ? { metadataUpdatedAt: p["metadataUpdatedAt"] }
              : {}),
            pinned: p["pinned"] === true,
            projectId: mappedProjectId,
            title:
              typeof p["title"] === "string" && p["title"].trim()
                ? p["title"].trim()
                : "Synced chat",
            updatedAt: rec.updatedAt,
          },
          options,
        );
        if (convResult.keptLocalAsPrimary === true) {
          keptLocalKeys.add(`${rec.kind}:${rec.id}`);
        }
        if (convResult.action === "conflict_copy") {
          conflicts += 1;
          conversationsApplied += 1;
          dataChanged = true;
        } else if (
          convResult.action === "created" ||
          convResult.action === "updated"
        ) {
          conversationsApplied += 1;
          dataChanged = true;
        }
      } catch {
        // Isolate per-record failures so one bad or deleted chat never stops sync.
      }
    }

    // 3. Owner custom / customised skills (never untrusted repo skills).
    for (const rec of records) {
      if (rec.kind !== "skill") continue;
      try {
        const p = rec.payload;
        const name = typeof p["name"] === "string" ? p["name"].trim() : "";
        const body = typeof p["body"] === "string" ? p["body"] : "";
        if (!name || !body.trim()) continue;
        const skillResult = await this.#options.dataBridge.applySkill({
          body,
          category:
            typeof p["category"] === "string" ? p["category"] : "Custom",
          description:
            typeof p["description"] === "string" ? p["description"] : "",
          enabled: p["enabled"] !== false,
          inputs: Array.isArray(p["inputs"])
            ? (p["inputs"] as SkillRecordV1["inputs"])
            : [],
          ...(p["mode"] === "ask" ||
          p["mode"] === "build" ||
          p["mode"] === "plan"
            ? { mode: p["mode"] }
            : {}),
          name,
          ...(Array.isArray(p["requestedTools"])
            ? {
                requestedTools: p["requestedTools"].filter(
                  (t): t is string => typeof t === "string",
                ),
              }
            : {}),
          ...(p["scope"] === "global" ||
          p["scope"] === "project" ||
          p["scope"] === "workspace"
            ? { scope: p["scope"] }
            : {}),
          title:
            typeof p["title"] === "string" && p["title"].trim()
              ? p["title"].trim()
              : name,
        });
        if (skillResult.changed) {
          skillsApplied += 1;
          dataChanged = true;
        }
      } catch {
        // Isolate per-record failures.
      }
    }

    // 4. Opt-in encrypted AI model provider API keys (never during backup restore,
    // never when `syncProviderKeys` is off).
    if (
      options.syncProviderKeys === true &&
      options.mode !== "restore" &&
      this.#options.dataBridge.applyProviderKey
    ) {
      const localKeyDigests = new Map<string, string>();
      if (this.#options.dataBridge.exportProviderKeys) {
        const currentLocalKeys = await this.#options.dataBridge
          .exportProviderKeys()
          .catch(() => []);
        for (const k of currentLocalKeys) {
          if (k.apiKey) {
            localKeyDigests.set(
              k.providerId,
              createHash("sha256").update(k.apiKey.trim()).digest("hex"),
            );
          }
        }
      }
      for (const rec of records) {
        if (rec.kind !== "provider_key_vault") continue;
        // Skip our own already-seen revisions so pulling an earlier echo
        // never resurrects a key the owner just deleted or rotated locally.
        const knownRev =
          options.knownRecordRevisions?.[`${rec.kind}:${rec.id}`] ?? 0;
        if (rec.revision <= knownRev) {
          keptLocalKeys.add(`${rec.kind}:${rec.id}`);
          continue;
        }
        try {
          const p = rec.payload;
          const providerId =
            typeof p["providerId"] === "string" ? p["providerId"] : "";
          if (
            !this.#cloudSync.ALLOWED_VAULT_PROVIDER_IDS.has(
              providerId as CloudSyncModule.VaultProviderIdV1,
            )
          ) {
            continue;
          }
          const isDeleted = rec.deleted === true || p["deleted"] === true;
          const updatedAt =
            typeof p["updatedAt"] === "string" ? p["updatedAt"] : rec.updatedAt;
          const lastSyncedDigest =
            options.knownSyncedProviderKeys?.[providerId];
          const currentDigest = localKeyDigests.get(providerId);
          // Only treat local key as a conflicting local edit if a local key exists
          // AND differs from the last synced value for this provider.
          const locallyModified =
            currentDigest !== undefined &&
            lastSyncedDigest !== undefined &&
            currentDigest !== lastSyncedDigest;
          const result = await this.#options.dataBridge.applyProviderKey(
            {
              ...(typeof p["apiKey"] === "string" && !isDeleted
                ? { apiKey: p["apiKey"] }
                : {}),
              ...(isDeleted ? { deleted: true } : {}),
              ...(typeof p["deletedAt"] === "string"
                ? { deletedAt: p["deletedAt"] }
                : {}),
              providerId:
                providerId as CloudSyncProviderKeyRecordV1["providerId"],
              updatedAt,
            },
            { locallyModified },
          );
          if (result.keptLocal === true) {
            keptLocalKeys.add(`${rec.kind}:${rec.id}`);
          }
          if (result.changed) {
            providerKeysApplied += 1;
          }
        } catch {
          // Isolate per-provider failures.
        }
      }
    }

    return {
      conflicts,
      conversations: conversationsApplied,
      dataChanged,
      deletedConversations,
      keptLocalKeys,
      projects: projectsApplied,
      providerKeys: providerKeysApplied,
      skills: skillsApplied,
    };
  }

  async #collectAllLocalRecords(
    revisions: Readonly<Record<string, number>>,
    options?: {
      readonly includeDeletions?: boolean;
      readonly includeProviderKeys?: boolean;
      readonly knownSyncedProviderKeys?: Readonly<Record<string, string>>;
    },
  ): Promise<{
    readonly records: readonly CloudSyncModule.SyncPlaintextRecordV1[];
    readonly skippedLocalOnly: readonly {
      readonly id: string;
      readonly title: string;
    }[];
  }> {
    const out: CloudSyncModule.SyncPlaintextRecordV1[] = [];
    const projects = this.#options.dataBridge.exportProjects();
    const projectIds = projects.map((p) => p.id);
    const localToSyncProjectId = new Map<string, string>();

    for (const project of projects) {
      const syncProjectId = canonicalSyncProjectKey(project.name);
      localToSyncProjectId.set(project.id, syncProjectId);
      out.push({
        id: syncProjectId,
        kind: "project",
        payload: {
          archived: project.archived,
          instructions: project.instructions,
          name: project.name,
          ...(project.preferredModelId
            ? { preferredModelId: project.preferredModelId }
            : {}),
          ...(project.preferredRouteId
            ? { preferredRouteId: project.preferredRouteId }
            : {}),
        },
        revision: Math.max(1, revisions[`project:${syncProjectId}`] ?? 1),
        updatedAt: project.updatedAt,
      });
    }

    const exported = normalizeExportedConversations(
      this.#options.dataBridge.exportConversations(projectIds),
    );
    for (const conv of exported.conversations) {
      const syncProjectId = conv.projectId
        ? (localToSyncProjectId.get(conv.projectId) ?? conv.projectId)
        : null;
      out.push({
        id: conv.id,
        kind: "conversation_delta",
        payload: {
          archived: conv.archived,
          messages: conv.messages,
          ...(conv.metadataUpdatedAt
            ? { metadataUpdatedAt: conv.metadataUpdatedAt }
            : {}),
          pinned: conv.pinned,
          projectId: syncProjectId,
          title: conv.title,
        },
        revision: Math.max(1, revisions[`conversation_delta:${conv.id}`] ?? 1),
        updatedAt: conv.updatedAt,
      });
    }

    if (options?.includeDeletions !== false) {
      for (const del of exported.deletions) {
        const syncProjectId = del.projectId
          ? (localToSyncProjectId.get(del.projectId) ?? del.projectId)
          : null;
        out.push({
          deleted: true,
          id: del.conversationId,
          kind: "conversation_delta",
          payload: {
            deleted: true,
            deletedAt: del.deletedAt,
            projectId: syncProjectId,
          },
          revision: Math.max(
            1,
            revisions[`conversation_delta:${del.conversationId}`] ?? 1,
          ),
          updatedAt: del.deletedAt,
        });
      }
    }

    const skills = await this.#options.dataBridge.exportSkills();
    const nowIso = new Date(this.#now()).toISOString();
    for (const skill of skills) {
      out.push({
        id: skill.name,
        kind: "skill",
        payload: {
          body: skill.body,
          category: skill.category,
          description: skill.description,
          enabled: skill.enabled,
          inputs: skill.inputs,
          ...(skill.mode ? { mode: skill.mode } : {}),
          name: skill.name,
          ...(skill.requestedTools
            ? { requestedTools: skill.requestedTools }
            : {}),
          ...(skill.scope ? { scope: skill.scope } : {}),
          title: skill.title,
        },
        revision: Math.max(1, revisions[`skill:${skill.name}`] ?? 1),
        updatedAt: nowIso,
      });
    }

    // Opt-in provider API keys are ONLY included during live sync when explicitly
    // enabled — NEVER during backup snapshots (`includeProviderKeys` is omitted).
    if (
      options?.includeProviderKeys === true &&
      this.#options.dataBridge.exportProviderKeys
    ) {
      const localKeys = await this.#options.dataBridge.exportProviderKeys();
      const presentProviders = new Set<string>();
      for (const entry of localKeys) {
        if (!entry.apiKey || entry.deleted) continue;
        presentProviders.add(entry.providerId);
        const id = `provider_key_${entry.providerId}`;
        out.push({
          id,
          kind: "provider_key_vault",
          payload: {
            apiKey: entry.apiKey,
            providerId: entry.providerId,
            schemaVersion: 1,
            updatedAt: entry.updatedAt,
          },
          revision: Math.max(1, revisions[`provider_key_vault:${id}`] ?? 1),
          updatedAt: entry.updatedAt,
        });
      }
      // Emit deletion tombstones for provider keys that were previously synced
      // and have since been removed locally on this computer.
      for (const providerId of Object.keys(
        options.knownSyncedProviderKeys ?? {},
      )) {
        if (presentProviders.has(providerId)) continue;
        if (
          !this.#cloudSync.ALLOWED_VAULT_PROVIDER_IDS.has(
            providerId as CloudSyncModule.VaultProviderIdV1,
          )
        ) {
          continue;
        }
        const id = `provider_key_${providerId}`;
        out.push({
          deleted: true,
          id,
          kind: "provider_key_vault",
          payload: {
            deleted: true,
            deletedAt: nowIso,
            providerId,
            schemaVersion: 1,
            updatedAt: nowIso,
          },
          revision: Math.max(1, revisions[`provider_key_vault:${id}`] ?? 1),
          updatedAt: nowIso,
        });
      }
    }

    return { records: out, skippedLocalOnly: exported.skippedLocalOnly };
  }

  async #makeClient(saved: CloudSyncSavedV1): Promise<{
    readonly client: CloudSyncModule.SyncClientV1;
    readonly paid: CloudSyncPaidLicenceV1;
  }> {
    const channel = this.#requireChannel();
    const paid = await this.#requirePaidLicence();
    if (!saved.enabled || !saved.recoveryKey) {
      throw new Error("Cloud Sync is not turned on for this computer.");
    }
    const keys = this.#cloudSync.deriveSyncKeys(saved.recoveryKey);
    const client = new this.#cloudSync.SyncClientV1({
      baseUrl: channel.serviceUrl,
      deviceName: this.#deviceName,
      ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
      keys,
      licenceToken: paid.token,
      platform: this.#platform,
    });
    return { client, paid };
  }

  #requireChannel(): SyncChannelV1 {
    if (!this.#options.channel) {
      throw new Error("Cloud Sync is not configured in this build.");
    }
    return this.#options.channel;
  }

  async #requirePaidLicence(): Promise<CloudSyncPaidLicenceV1> {
    const paid = await this.#options.getPaidLicence();
    if (!paid) {
      throw new Error(
        "Cloud Sync requires an active Cloud Sync (£7/mo), Plus (£12/mo), or Pro (£30/mo) plan.",
      );
    }
    return paid;
  }

  async #buildStatus(saved: CloudSyncSavedV1): Promise<CloudSyncStatusViewV1> {
    const paid = await this.#options.getPaidLicence().catch(() => undefined);
    const deletionLicence =
      paid ??
      (await this.#options.getDeletionLicence?.().catch(() => undefined));
    let projectCount = 0;
    let conversationCount = 0;
    let localOnlyExcluded = 0;
    let skillCount = 0;
    try {
      const projects = this.#options.dataBridge.exportProjects();
      projectCount = projects.length;
      const exported = normalizeExportedConversations(
        this.#options.dataBridge.exportConversations(projects.map((p) => p.id)),
      );
      conversationCount = exported.conversations.length;
      localOnlyExcluded = exported.skippedLocalOnly.length;
      skillCount = (await this.#options.dataBridge.exportSkills()).length;
    } catch {
      // Non-fatal if runtime is still starting up.
    }
    return {
      available: this.#options.channel !== undefined,
      backupPolicy: cloudSyncBackupPolicyForPlan(paid?.planId),
      canDeleteCloudData:
        this.#options.channel !== undefined && deletionLicence !== undefined,
      cursor: saved.cursor,
      ...(paid ? { deviceId: paid.deviceId } : {}),
      deviceName: this.#deviceName,
      enabled: saved.enabled && Boolean(saved.recoveryKey),
      hasPaidPlan: paid !== undefined,
      ...(saved.lastAutoBackupAt
        ? { lastAutoBackupAt: saved.lastAutoBackupAt }
        : {}),
      ...(saved.lastBackupAttemptAt
        ? { lastBackupAttemptAt: saved.lastBackupAttemptAt }
        : {}),
      ...(saved.lastBackupError
        ? { lastBackupError: saved.lastBackupError }
        : {}),
      ...(saved.lastBackupStatus
        ? { lastBackupStatus: saved.lastBackupStatus }
        : {}),
      ...(saved.lastError ? { lastError: saved.lastError } : {}),
      ...(saved.lastSyncedAt ? { lastSyncedAt: saved.lastSyncedAt } : {}),
      localCounts: {
        conversations: conversationCount,
        localOnlyExcluded,
        projects: projectCount,
        skills: skillCount,
      },
      ...(saved.oldestRestorePointAt
        ? { oldestRestorePointAt: saved.oldestRestorePointAt }
        : {}),
      ...(paid ? { planId: paid.planId, planName: paid.planName } : {}),
      schemaVersion: 1,
      ...(this.#options.channel
        ? { serviceUrl: this.#options.channel.serviceUrl }
        : {}),
      skippedItems: saved.skippedItems ?? [],
      syncDeletions: saved.syncDeletions !== false,
      syncProviderKeys: saved.syncProviderKeys === true,
      syncedProviderKeyIds:
        saved.syncProviderKeys === true
          ? Object.keys(saved.knownSyncedProviderKeys ?? {}).sort()
          : [],
      syncing: this.#syncing,
    };
  }

  #emptySaved(): CloudSyncSavedV1 {
    return {
      cursor: 0,
      enabled: false,
      knownSyncedProviderKeys: {},
      projectIdMap: {},
      pushedDigests: {},
      recordRevisions: {},
      schemaVersion: 1,
      syncDeletions: true,
      syncProviderKeys: false,
    };
  }

  async #load(): Promise<CloudSyncSavedV1> {
    let raw: Buffer;
    try {
      raw = await readFile(this.#options.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.#emptySaved();
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(
        this.#options.encryption.decryptString(raw),
      ) as Record<string, unknown>;
      if (parsed["schemaVersion"] !== 1) return this.#emptySaved();
      return {
        cursor:
          typeof parsed["cursor"] === "number" &&
          Number.isSafeInteger(parsed["cursor"]) &&
          parsed["cursor"] >= 0
            ? parsed["cursor"]
            : 0,
        enabled: parsed["enabled"] === true,
        knownSyncedProviderKeys:
          parsed["knownSyncedProviderKeys"] &&
          typeof parsed["knownSyncedProviderKeys"] === "object" &&
          !Array.isArray(parsed["knownSyncedProviderKeys"])
            ? (parsed["knownSyncedProviderKeys"] as Record<string, string>)
            : {},
        ...(typeof parsed["lastAutoBackupAt"] === "string"
          ? { lastAutoBackupAt: parsed["lastAutoBackupAt"] }
          : {}),
        ...(typeof parsed["lastBackupAttemptAt"] === "string"
          ? { lastBackupAttemptAt: parsed["lastBackupAttemptAt"] }
          : {}),
        ...(typeof parsed["lastBackupError"] === "string"
          ? { lastBackupError: parsed["lastBackupError"] }
          : {}),
        ...(parsed["lastBackupStatus"] === "ok" ||
        parsed["lastBackupStatus"] === "failed" ||
        parsed["lastBackupStatus"] === "skipped"
          ? { lastBackupStatus: parsed["lastBackupStatus"] }
          : {}),
        ...(typeof parsed["lastError"] === "string"
          ? { lastError: parsed["lastError"] }
          : {}),
        ...(typeof parsed["lastSyncedAt"] === "string"
          ? { lastSyncedAt: parsed["lastSyncedAt"] }
          : {}),
        ...(typeof parsed["oldestRestorePointAt"] === "string"
          ? { oldestRestorePointAt: parsed["oldestRestorePointAt"] }
          : {}),
        projectIdMap:
          parsed["projectIdMap"] &&
          typeof parsed["projectIdMap"] === "object" &&
          !Array.isArray(parsed["projectIdMap"])
            ? (parsed["projectIdMap"] as Record<string, string>)
            : {},
        pushedDigests:
          parsed["pushedDigests"] &&
          typeof parsed["pushedDigests"] === "object" &&
          !Array.isArray(parsed["pushedDigests"])
            ? (parsed["pushedDigests"] as Record<string, string>)
            : {},
        recordRevisions:
          parsed["recordRevisions"] &&
          typeof parsed["recordRevisions"] === "object" &&
          !Array.isArray(parsed["recordRevisions"])
            ? (parsed["recordRevisions"] as Record<string, number>)
            : {},
        ...(typeof parsed["recoveryKey"] === "string"
          ? { recoveryKey: parsed["recoveryKey"] }
          : {}),
        schemaVersion: 1,
        ...(Array.isArray(parsed["skippedItems"])
          ? {
              skippedItems: parsed[
                "skippedItems"
              ] as readonly CloudSyncSkippedItemV1[],
            }
          : {}),
        syncDeletions: parsed["syncDeletions"] !== false,
        syncProviderKeys: parsed["syncProviderKeys"] === true,
      };
    } catch {
      throw new Error("Could not read the saved Cloud Sync settings.");
    }
  }

  async #save(saved: CloudSyncSavedV1): Promise<void> {
    await writePrivateFile(
      this.#options.file,
      this.#options.encryption.encryptString(JSON.stringify(saved)),
    );
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work, work);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function skillRecordToSaveInput(
  record: CloudSyncSkillRecordV1,
): SkillSaveInputV1 {
  return {
    body: record.body,
    category: record.category,
    description: record.description,
    enabled: record.enabled,
    inputs: record.inputs,
    ...(record.mode ? { mode: record.mode } : {}),
    name: record.name,
    ...(record.requestedTools ? { requestedTools: record.requestedTools } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
    title: record.title,
  };
}
