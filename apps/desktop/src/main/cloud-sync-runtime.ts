import { createHash, randomBytes } from "node:crypto";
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

import {
  listCloudBriefings,
  saveCloudBriefing,
} from "./cloud-briefings-client.js";
import type {
  IncomingProjectPlaceV1,
  ProjectPlaceV1,
} from "./cloud-sync-projects.js";
import { answerForOtherDevicesV1, drawnAnswerV1 } from "./rich-answer-cards.js";
import {
  CloudOwnerMigrateError,
  deriveCloudOwnerId,
  isValidCloudConnectorProviderKind,
  listPromotedCloudConnectors,
  migrateCloudOwner,
  normalizeCloudConnectorId,
  type PromotedCloudConnectorViewV1,
} from "./cloud-connector-promotion.js";
import {
  CloudConnectorTokenVaultClient,
  type CloudConnectorTokenAuthorityV1,
  type PromotedCloudConnectorBindingV1,
} from "./cloud-connector-token-vault.js";
import {
  loadCarriedConnectionsV1,
  NOTHING_CARRIED,
  type CarriedConnectionsStateV1,
  type OwnConnectionsV1,
} from "./carried-connections.js";
import {
  NOT_SHARING,
  readSharingChoiceV1,
  type ConnectionSharingChoiceV1,
} from "./connection-sharing.js";
import {
  CloudPushWakeDeduplicator,
  sendZeroContentMobilePush,
  type CloudPushNotifyResultV1,
} from "./cloud-push-client.js";
import { serviceForSourceId } from "./connector-tools.js";
import {
  stripLegacyDataImagesForCloudSync,
  toPortableSyncMemoryCategory,
  type CloudSyncApplyConversationOptionsV1,
  type CloudSyncApplyConversationResultV1,
  type CloudSyncApplyMemoryOptionsV1,
  type CloudSyncApplyMemoryResultV1,
  type CloudSyncConversationMessageV1,
  type CloudSyncConversationRecordV1,
  type CloudSyncConversationsExportV1,
  type CloudSyncMemoryRecordV1,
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
const VAULT_MEMBER_RECORD_PREFIX = "member:";
const REGIONAL_PREFS_SYNC_RECORD_ID = "prefs_regional_v1";
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface CloudSyncRegionalPreferencesV1 {
  readonly currencyDisplay: "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
  readonly dateFormat: "auto" | "dmy" | "iso" | "mdy";
  readonly regionCountry: string;
  readonly schemaVersion: 1;
  readonly unitSystem: "auto" | "metric" | "uk" | "us";
  readonly updatedAt?: string;
}

function normalizeSyncedRegionalPrefs(
  raw: Record<string, unknown>,
  fallbackUpdatedAt: string,
): CloudSyncRegionalPreferencesV1 | undefined {
  if (raw["preferenceKind"] !== "regional") return undefined;
  const rawUnit =
    typeof raw["unitSystem"] === "string"
      ? raw["unitSystem"].trim().toLowerCase()
      : "auto";
  const rawCountry =
    typeof raw["regionCountry"] === "string"
      ? raw["regionCountry"].trim().toUpperCase()
      : "AUTO";
  const rawCurrency =
    typeof raw["currencyDisplay"] === "string"
      ? raw["currencyDisplay"].trim().toUpperCase()
      : "AUTO";
  const rawDate =
    typeof raw["dateFormat"] === "string"
      ? raw["dateFormat"].trim().toLowerCase()
      : "auto";
  const rawUpdatedAt =
    typeof raw["updatedAt"] === "string" &&
    raw["updatedAt"].trim().length > 0 &&
    Number.isFinite(Date.parse(raw["updatedAt"]))
      ? raw["updatedAt"].trim()
      : Number.isFinite(Date.parse(fallbackUpdatedAt))
        ? fallbackUpdatedAt
        : undefined;
  return {
    currencyDisplay:
      rawCurrency === "AUD" ||
      rawCurrency === "AUTO" ||
      rawCurrency === "CAD" ||
      rawCurrency === "EUR" ||
      rawCurrency === "GBP" ||
      rawCurrency === "USD"
        ? rawCurrency
        : "AUTO",
    dateFormat:
      rawDate === "auto" ||
      rawDate === "dmy" ||
      rawDate === "iso" ||
      rawDate === "mdy"
        ? rawDate
        : "auto",
    regionCountry:
      rawCountry === "AUTO" || /^[A-Z]{2}$/u.test(rawCountry)
        ? rawCountry
        : "AUTO",
    schemaVersion: 1,
    unitSystem:
      rawUnit === "auto" ||
      rawUnit === "metric" ||
      rawUnit === "uk" ||
      rawUnit === "us"
        ? rawUnit
        : "auto",
    ...(rawUpdatedAt ? { updatedAt: rawUpdatedAt } : {}),
  };
}

function buildCanonicalRegionalPrefsPayload(
  prefs: CloudSyncRegionalPreferencesV1,
): Record<string, unknown> {
  return {
    currencyDisplay: prefs.currencyDisplay,
    dateFormat: prefs.dateFormat,
    preferenceKind: "regional",
    regionCountry: prefs.regionCountry,
    schemaVersion: 1,
    unitSystem: prefs.unitSystem,
    updatedAt: prefs.updatedAt ?? "",
  };
}

function vaultMemberRecordId(deviceId: string): string {
  return `${VAULT_MEMBER_RECORD_PREFIX}${deviceId.trim()}`;
}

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
  readonly conversationIds?: readonly string[];
  readonly id: string;
  readonly instructions: string;
  readonly name: string;
  /** The project on this computer that this one sits inside. */
  readonly parentProjectId?: string;
  readonly preferredModelId?: string;
  readonly preferredRouteId?: string;
  /**
   * True when an inbound project record (such as from mobile) omits desktop-only
   * model/route preferences so applying it preserves existing desktop settings.
   */
  readonly preserveUnspecifiedPreferences?: boolean;
  readonly projectId?: string;
  /** The project on this computer that this one is, when the names differ. */
  readonly localProjectId?: string;
  /** The other device gave that project its new name, so it applies here too. */
  readonly renamed?: boolean;
  readonly updatedAt: string;
}

/**
 * Lightweight persisted metadata for inbound E2EE `kind: "project"` records
 * (including mobile `proj_<24 hex>` records with `projectId` and
 * `conversationIds`) so Desktop & Mobile stay aligned without ping-pong.
 */
export interface CloudSyncSyncedProjectMetadataV1 {
  readonly archived?: boolean;
  readonly conversationIds: readonly string[];
  readonly deleted?: boolean;
  readonly instructions: string;
  readonly localProjectId?: string;
  readonly name: string;
  readonly projectId: string;
  readonly recordId: string;
  readonly updatedAt: string;
}

interface CloudSyncPulledProjectV1 {
  readonly archived: boolean;
  readonly canonicalKey?: string;
  readonly deleted: boolean;
  readonly instructions: string;
  readonly name: string;
  readonly recordId: string;
  readonly saysFormerNames?: boolean;
  /** Left out when the device does not say where the project sits. */
  readonly parentId?: string | null;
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
  applyMemory?(
    record: CloudSyncMemoryRecordV1,
    options?: CloudSyncApplyMemoryOptionsV1,
  ): CloudSyncApplyMemoryResultV1;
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
  applyRegionalPreferences?(record: CloudSyncRegionalPreferencesV1): {
    readonly changed: boolean;
    readonly keptLocal?: boolean;
  };
  applySkill(record: CloudSyncSkillRecordV1): Promise<{
    readonly changed: boolean;
  }>;
  exportConversations(
    projectIds: readonly string[],
  ): CloudSyncConversationsExportV1 | readonly CloudSyncConversationRecordV1[];
  exportMemories?(): readonly CloudSyncMemoryRecordV1[];
  exportProjects(): readonly CloudSyncProjectRecordV1[];
  exportProviderKeys?(): Promise<readonly CloudSyncProviderKeyRecordV1[]>;
  exportRegionalPreferences?(): CloudSyncRegionalPreferencesV1 | undefined;
  exportSkills(): Promise<readonly CloudSyncSkillRecordV1[]>;
  /** Apps connected here, or undefined while Teyrin is still opening. */
  exportConnections?(
    state: CarriedConnectionsStateV1,
    choice: ConnectionSharingChoiceV1,
    bindings: readonly PromotedCloudConnectorBindingV1[],
  ): Promise<OwnConnectionsV1 | undefined>;
  /** Which project each chat here is in, or null for none. */
  conversationProjects?(): ReadonlyMap<string, string | null>;
  /** Moves a chat to another project, and refuses while it is being answered. */
  moveConversation?(conversationId: string, projectId: string | null): void;
  /** Moves and archives projects to match another computer. */
  arrangeProjects?(
    incoming: readonly IncomingProjectPlaceV1[],
    agreed: Readonly<Record<string, ProjectPlaceV1>>,
  ): {
    readonly changed: boolean;
    readonly waiting: Readonly<Record<string, ProjectPlaceV1>>;
  };
  /** An app was connected, changed or disconnected on another computer. */
  onConnectionsChanged?(): void;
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
  /** Bounded timeout (ms) for incremental vault-membership probes on vault transitions (defaults to 5000ms). */
  readonly membershipProbeTimeoutMs?: number;
  readonly now?: () => number;
  readonly platform?: "linux" | "macos" | "windows";
}

export interface CloudSyncSkippedItemV1 {
  readonly id: string;
  readonly reason: string;
  readonly reasonKind?: "local_only" | "other" | "secret" | "size";
  readonly title?: string;
}

export interface CloudSyncLeftBehindVaultSummaryV1 {
  readonly briefingCount: number;
  readonly connectorCount: number;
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
  /** True when a previous vault setup was interrupted and retrying will resume the same recovery key. */
  readonly hasPendingSetupRecovery: boolean;
  readonly lastAutoBackupAt?: string;
  readonly lastBackupAttemptAt?: string;
  readonly lastBackupError?: string;
  readonly lastBackupStatus?: "failed" | "ok" | "skipped";
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  /** Populated when the user left a shared vault and chose to keep connectors/briefings on the old vault. */
  readonly leftBehindVaultSummary?: CloudSyncLeftBehindVaultSummaryV1;
  readonly localCounts: {
    readonly conversations: number;
    readonly localOnlyExcluded: number;
    readonly projects: number;
    readonly skills: number;
  };
  /** On a plan, with chats already synced by a device this one has no key from. */
  readonly chatsOnAnotherDevice?: boolean;
  /** Subscribed, or accepted, with the plan's cloud features described. */
  readonly planAgreed: boolean;
  /** True when the owner turned Cloud Sync off or deleted cloud data on this computer. */
  readonly manuallyDisabled?: boolean;
  readonly oldestRestorePointAt?: string;
  /** True ONLY when another device has actually joined/synced with this vault (or unverified probe failure). */
  readonly ownerScopeShared: boolean;
  /** True when a remote membership probe failed on a bad connection (fails closed until a later check confirms solo). */
  readonly ownerScopeSharedUnverified?: boolean;
  /** Default on when Cloud Sync is enabled: send zero-content wake pings to linked phones. */
  readonly phoneWakeAlerts: boolean;
  readonly planId?: CloudSyncPaidLicenceV1["planId"];
  readonly planName?: string;
  /** True when Cloud Sync was turned on automatically and the owner has not yet saved/dismissed the recovery key reminder. */
  readonly recoveryKeyBackupPending?: boolean;
  readonly schemaVersion: 1;
  readonly serviceUrl?: string;
  readonly skippedItems: readonly CloudSyncSkippedItemV1[];
  readonly syncDeletions: boolean;
  /** Zero-knowledge sync of approved AI model provider API keys. Part of the plan. */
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
  readonly restoredMemories?: number;
  readonly restoredProjects: number;
  readonly restoredSkills: number;
}

interface CloudSyncConversationTaintV1 {
  readonly hasPrivateConnectorData?: boolean;
  readonly hasUntrustedExternalContent?: boolean;
}

interface CloudSyncSavedV1 {
  readonly activeOwnerId?: string;
  /** The project each chat was in at the last sync. Chats in none are left out. */
  readonly conversationPlaces?: Readonly<Record<string, string>>;
  /** Moves made on another device that could not be made here yet. */
  readonly conversationPlacesWaiting?: Readonly<Record<string, string | null>>;
  readonly conversationTaint?: Record<string, CloudSyncConversationTaintV1>;
  readonly cursor: number;
  readonly enabled: boolean;
  readonly knownSyncedProviderKeys?: Record<string, string>;
  readonly lastAutoBackupAt?: string;
  readonly lastBackupAttemptAt?: string;
  readonly lastBackupError?: string;
  readonly lastBackupStatus?: "failed" | "ok" | "skipped";
  readonly lastError?: string;
  readonly lastNamespaceId?: string;
  readonly lastSoloVaultCursor?: number;
  readonly lastSoloVaultEnvelopeCount?: number;
  readonly lastSyncedAt?: string;
  readonly leftBehindVaultSummary?: CloudSyncLeftBehindVaultSummaryV1;
  readonly manuallyDisabled?: boolean;
  readonly oldestRestorePointAt?: string;
  readonly ownerScopeShared?: boolean;
  readonly ownerScopeSharedUnverified?: boolean;
  readonly ownerSecret?: string;
  readonly pendingSetupRecoveryKey?: string;
  /** Phones that have been given the plan and the key to the synced chats. */
  readonly phonesLinked?: readonly string[];
  readonly phoneWakeAlerts?: boolean;
  /** Subscribed, or accepted, with the plan's cloud features described. */
  readonly planAgreed?: boolean;
  readonly previousSharedOwnerId?: string;
  readonly projectIdMap: Record<string, string>;
  /** Where each project here sat at the last sync, by its id on this computer. */
  readonly projectPlaces?: Record<string, ProjectPlaceV1>;
  /** Places another computer asked for that could not be taken up yet. */
  readonly projectPlacesWaiting?: Readonly<Record<string, ProjectPlaceV1>>;
  readonly promotedConnectors?: Record<string, PromotedCloudConnectorBindingV1>;
  readonly connectionSharing?: ConnectionSharingChoiceV1;
  /** Apps connected on one computer and used on the others. */
  readonly carried?: CarriedConnectionsStateV1;
  readonly pushedDigests: Record<string, string>;
  readonly recordRevisions: Record<string, number>;
  readonly recoveryKey?: string;
  readonly recoveryKeyBackupPending?: boolean;
  readonly schemaVersion: 1;
  readonly skippedItems?: readonly CloudSyncSkippedItemV1[];
  readonly syncDeletions?: boolean;
  readonly syncedProjects?: Record<string, CloudSyncSyncedProjectMetadataV1>;
  readonly syncProviderKeys?: boolean;
}

const MAX_LINKED_PHONES = 50;

function loadedProjectPlaces(value: unknown): Record<string, ProjectPlaceV1> {
  const places: Record<string, ProjectPlaceV1> = {};
  if (!value || typeof value !== "object") return places;
  for (const [id, place] of Object.entries(value)) {
    if (!place || typeof place !== "object") continue;
    const { archived, parentId } = place as Record<string, unknown>;
    places[id] = {
      archived: archived === true,
      parentId: typeof parentId === "string" ? parentId : null,
    };
  }
  return places;
}

/** What the owner has said yes or no to, which outlives turning sync off. */
function planChoices(
  saved: CloudSyncSavedV1,
): Pick<
  CloudSyncSavedV1,
  "carried" | "phonesLinked" | "planAgreed" | "syncProviderKeys"
> {
  return {
    // What another computer brought is taken away again once sync is off, so
    // it has to be remembered. What was heard belongs to the vault it came from.
    ...(saved.carried
      ? {
          carried: {
            ...NOTHING_CARRIED,
            leftOut: saved.carried.leftOut,
            placed: saved.carried.placed,
          },
        }
      : {}),
    ...(saved.phonesLinked ? { phonesLinked: saved.phonesLinked } : {}),
    ...(saved.planAgreed ? { planAgreed: true } : {}),
    syncProviderKeys: saved.syncProviderKeys === true,
  };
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

/** The day a passing fact ends, or nothing when it is missing or not a date. */
function syncedLastDay(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const day = value.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/u.test(day) && Number.isFinite(Date.parse(day))
    ? day
    : undefined;
}

/** Connected apps travel beside the model keys, under their own ids. */
function isConnectionRecord(record: {
  readonly id: string;
  readonly kind: string;
}): boolean {
  return (
    record.kind === "provider_key_vault" && record.id.startsWith("connection_")
  );
}

function digestSyncRecord(
  record: Pick<
    CloudSyncModule.SyncPlaintextRecordV1,
    "deleted" | "kind" | "payload"
  >,
): string {
  if (record.kind === "memory") {
    const p = record.payload;
    const slot = typeof p["slot"] === "string" ? p["slot"].trim() : "";
    const deleted = record.deleted === true || p["deleted"] === true;
    const lastDay = deleted ? undefined : syncedLastDay(p["expiresAt"]);
    return digestPayload({
      category: toPortableSyncMemoryCategory(p["category"], slot),
      deleted,
      // Left out when there is none, so facts already in step are not sent again.
      ...(lastDay ? { expiresAt: lastDay } : {}),
      slot,
      text:
        record.deleted === true || p["deleted"] === true
          ? ""
          : typeof p["text"] === "string"
            ? p["text"].trim()
            : "",
    });
  }
  if (record.kind === "project") {
    const p = record.payload;
    const deleted = record.deleted === true || p["deleted"] === true;
    return digestPayload({
      archived: p["archived"] === true,
      deleted,
      instructions:
        !deleted && typeof p["instructions"] === "string"
          ? p["instructions"]
          : "",
      name: !deleted && typeof p["name"] === "string" ? p["name"].trim() : "",
      ...(typeof p["parentProjectId"] === "string" && p["parentProjectId"]
        ? { parentProjectId: p["parentProjectId"] }
        : {}),
      ...(Array.isArray(p["formerIds"]) && p["formerIds"].length > 0
        ? { formerIds: p["formerIds"] }
        : {}),
      ...(typeof p["preferredModelId"] === "string" && p["preferredModelId"]
        ? { preferredModelId: p["preferredModelId"] }
        : {}),
      ...(typeof p["preferredRouteId"] === "string" && p["preferredRouteId"]
        ? { preferredRouteId: p["preferredRouteId"] }
        : {}),
    });
  }
  // Says how the sender behaves, not what the record holds.
  return digestPayload({ ...record.payload, followsPlaces: undefined });
}

function parseSyncedProjectConversationIds(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 160 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 500) break;
  }
  return out;
}

function sanitizeLoadedSyncedProjects(
  raw: unknown,
): Record<string, CloudSyncSyncedProjectMetadataV1> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CloudSyncSyncedProjectMetadataV1> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !key.trim() ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      continue;
    }
    const entry = value as Record<string, unknown>;
    const recordId =
      typeof entry["recordId"] === "string" && entry["recordId"].trim()
        ? entry["recordId"].trim()
        : key.trim();
    const projectId =
      typeof entry["projectId"] === "string" && entry["projectId"].trim()
        ? entry["projectId"].trim()
        : recordId;
    const name = typeof entry["name"] === "string" ? entry["name"] : "";
    const instructions =
      typeof entry["instructions"] === "string" ? entry["instructions"] : "";
    const updatedAt =
      typeof entry["updatedAt"] === "string" ? entry["updatedAt"] : "";
    out[recordId] = {
      ...(entry["archived"] === true ? { archived: true } : {}),
      conversationIds: parseSyncedProjectConversationIds(
        entry["conversationIds"],
      ),
      ...(entry["deleted"] === true ? { deleted: true } : {}),
      instructions,
      ...(typeof entry["localProjectId"] === "string" &&
      entry["localProjectId"].trim()
        ? { localProjectId: entry["localProjectId"].trim() }
        : {}),
      name,
      projectId,
      recordId,
      updatedAt,
    };
  }
  return out;
}

function sanitizeLoadedPromotedConnectors(
  raw: unknown,
): Record<string, PromotedCloudConnectorBindingV1> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, PromotedCloudConnectorBindingV1> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const rawId =
      typeof entry["connectorId"] === "string" ? entry["connectorId"] : key;
    let connectorId: string;
    try {
      connectorId = normalizeCloudConnectorId(rawId);
    } catch {
      continue;
    }
    const providerKind = entry["providerKind"];
    if (!isValidCloudConnectorProviderKind(providerKind)) continue;
    const mcpServerId =
      typeof entry["mcpServerId"] === "string" && entry["mcpServerId"].trim()
        ? entry["mcpServerId"].trim()
        : undefined;
    const updatedAt =
      typeof entry["updatedAt"] === "string" && entry["updatedAt"].trim()
        ? entry["updatedAt"].trim()
        : new Date(0).toISOString();
    out[connectorId] = {
      connectorId,
      ...(mcpServerId ? { mcpServerId } : {}),
      ...(typeof entry["ownerId"] === "string"
        ? { ownerId: entry["ownerId"] }
        : {}),
      ...(entry["carried"] === true ? { carried: true } : {}),
      ...(typeof entry["connectionId"] === "string"
        ? { connectionId: entry["connectionId"] }
        : {}),
      providerKind,
      updatedAt,
      usesCloudTokenVault: entry["usesCloudTokenVault"] === true,
    };
  }
  return out;
}

const VALID_OWNER_SECRET_RE = /^[0-9a-f]{64}$/iu;
const VALID_NAMESPACE_ID_RE = /^[0-9a-f]{16,64}$/iu;
const SYNC_CONNECTOR_SOURCE_ID_RE =
  /^(?:gmail|calendar|drive|outlook|sharepoint|microsoft|google|github|notion|sentry|mail|linear|stripe|mcp|connector)[._:]/iu;
const SYNC_CONNECTOR_CONTENT_HINT_RE =
  /\[\[(?:tool|connector):(?:gmail|calendar|drive|outlook|sharepoint|microsoft|google|github|notion|sentry|mail|linear|stripe|mcp|cloud_connector)[._:]/iu;

function sanitizeLoadedConversationTaint(
  raw: unknown,
): Record<string, CloudSyncConversationTaintV1> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CloudSyncConversationTaintV1> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !key.trim() ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      continue;
    }
    const entry = value as Record<string, unknown>;
    const hasPrivateConnectorData = entry["hasPrivateConnectorData"] === true;
    const hasUntrustedExternalContent =
      hasPrivateConnectorData || entry["hasUntrustedExternalContent"] === true;
    if (hasPrivateConnectorData || hasUntrustedExternalContent) {
      out[key] = {
        ...(hasPrivateConnectorData ? { hasPrivateConnectorData: true } : {}),
        ...(hasUntrustedExternalContent
          ? { hasUntrustedExternalContent: true }
          : {}),
      };
    }
  }
  return out;
}

function inferConversationTaintFromMessages(
  messages: readonly CloudSyncConversationMessageV1[],
): CloudSyncConversationTaintV1 {
  let hasPrivateConnectorData = false;
  let hasUntrustedExternalContent = false;
  for (const msg of messages) {
    if (msg.sourceTrust === "external") {
      hasUntrustedExternalContent = true;
    }
    if (SYNC_CONNECTOR_CONTENT_HINT_RE.test(msg.content)) {
      hasPrivateConnectorData = true;
      hasUntrustedExternalContent = true;
    }
    for (const cite of msg.citations ?? []) {
      if (
        serviceForSourceId(cite.id) ||
        SYNC_CONNECTOR_SOURCE_ID_RE.test(cite.id) ||
        cite.locator.startsWith("teyrin-service://")
      ) {
        hasPrivateConnectorData = true;
        hasUntrustedExternalContent = true;
      } else if (/^https?:\/\//iu.test(cite.locator)) {
        hasUntrustedExternalContent = true;
      }
    }
  }
  return {
    ...(hasPrivateConnectorData ? { hasPrivateConnectorData: true } : {}),
    ...(hasUntrustedExternalContent
      ? { hasUntrustedExternalContent: true }
      : {}),
  };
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
  readonly #membershipProbeTimeoutMs: number;
  readonly #now: () => number;
  readonly #options: CloudSyncRuntimeOptionsV1;
  readonly #platform: "linux" | "macos" | "windows";
  readonly #pushDeduplicator = new CloudPushWakeDeduplicator();
  readonly #tokenVault: CloudConnectorTokenVaultClient;
  #queue: Promise<unknown> = Promise.resolve();
  #syncing = false;
  #chatsOnAnotherDevice = false;

  private constructor(
    options: CloudSyncRuntimeOptionsV1,
    cloudSync: typeof CloudSyncModule,
  ) {
    this.#options = options;
    this.#cloudSync = cloudSync;
    this.#now = options.now ?? Date.now;
    this.#membershipProbeTimeoutMs =
      typeof options.membershipProbeTimeoutMs === "number" &&
      Number.isFinite(options.membershipProbeTimeoutMs) &&
      options.membershipProbeTimeoutMs >= 10
        ? Math.min(30_000, Math.round(options.membershipProbeTimeoutMs))
        : 5_000;
    this.#deviceName = (
      options.deviceName?.trim() || defaultDeviceName()
    ).slice(0, 60);
    this.#platform = options.platform ?? defaultPlatform();
    this.#tokenVault = new CloudConnectorTokenVaultClient({
      deviceName: this.#deviceName,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      getAuthContext: async () => {
        const channel = this.#options.channel;
        if (!channel) return undefined;
        const paid = await this.#options
          .getPaidLicence()
          .catch(() => undefined);
        if (!paid) return undefined;
        const ownerId = await this.getCloudOwnerId();
        return {
          licenceToken: paid.token,
          ownerId,
          serviceUrl: channel.serviceUrl,
        };
      },
      listBindings: () => this.listPersistedPromotedCloudConnectors(),
      now: this.#now,
      platform: this.#platform,
    });
  }

  public static async create(
    options: CloudSyncRuntimeOptionsV1,
  ): Promise<CloudSyncRuntime> {
    return new CloudSyncRuntime(options, await import("@teyrin/cloud-sync"));
  }

  public get available(): boolean {
    return this.#options.channel !== undefined;
  }

  /**
   * Main-process-only Single-Authority Cloud Token Vault authority used by
   * Desktop OAuth runtimes (Microsoft 365, MCP OAuth, GitHub App OAuth) to
   * fetch short-lived access tokens whenever a connector is promoted to cloud.
   */
  public get tokenAuthority(): CloudConnectorTokenAuthorityV1 {
    return this.#tokenVault;
  }

  /**
   * Returns true ONLY when Cloud Sync is enabled AND a Recovery Key is present
   * on this computer (required before enabling phone cloud connector access).
   */
  public isCloudSyncEnabled(): Promise<boolean> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      return (
        saved.enabled && Boolean(saved.recoveryKey && saved.recoveryKey.trim())
      );
    });
  }

  /**
   * Derives a stable personal 64-hex `X-Teyrin-Owner-Id` in the main process:
   * - `sha256("teyrin-owner-v1:" + recoveryKey)` when Cloud Sync Recovery Key
   *   is configured (matching iOS & Android byte-for-byte), OR
   * - the last persisted `activeOwnerId` (preserved when Cloud Sync is turned
   *   off so active cloud connectors and briefings are never orphaned!), OR
   * - `sha256("teyrin-owner-v1:" + ownerSecret)` backed by a persisted 32-byte
   *   random main-process secret stored encrypted in OS safeStorage.
   * NEVER sent to the renderer or model prompts.
   */
  public getCloudOwnerId(): Promise<string> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const existingOwner = this.#resolveExistingOwnerId(saved);
      if (existingOwner) {
        return existingOwner;
      }
      const ownerSecret = randomBytes(32).toString("hex");
      const activeOwnerId = deriveCloudOwnerId(ownerSecret);
      await this.#save({
        ...saved,
        activeOwnerId,
        ownerScopeShared: false,
        ownerSecret,
      });
      return activeOwnerId;
    });
  }

  #resolveExistingOwnerId(saved: CloudSyncSavedV1): string | undefined {
    if (saved.recoveryKey && saved.recoveryKey.trim()) {
      return deriveCloudOwnerId(saved.recoveryKey);
    }
    if (
      saved.activeOwnerId &&
      VALID_OWNER_SECRET_RE.test(saved.activeOwnerId)
    ) {
      return saved.activeOwnerId;
    }
    if (saved.ownerSecret && VALID_OWNER_SECRET_RE.test(saved.ownerSecret)) {
      return deriveCloudOwnerId(saved.ownerSecret);
    }
    return undefined;
  }

  #resolveExistingNamespaceId(saved: CloudSyncSavedV1): string | undefined {
    if (saved.recoveryKey && saved.recoveryKey.trim()) {
      try {
        return this.#cloudSync.deriveSyncKeys(saved.recoveryKey).namespaceId;
      } catch {
        // Fall back to last persisted namespace ID below.
      }
    }
    if (
      saved.lastNamespaceId &&
      VALID_NAMESPACE_ID_RE.test(saved.lastNamespaceId)
    ) {
      return saved.lastNamespaceId;
    }
    return undefined;
  }

  #createPullInspectingFetcher(
    onPullMetadata: (meta: {
      readonly envelopeCount: number;
      readonly nextCursor: number;
      readonly otherDevicesPresent: boolean;
    }) => void,
  ): typeof fetch {
    const baseFetcher = this.#options.fetcher ?? fetch;
    return async (input, init) => {
      const res = await baseFetcher(input, init);
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (!res.ok || !urlStr.includes("/v1/sync/pull")) {
        return res;
      }
      const text = await res.text();
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const otherDevicesPresent =
          parsed["otherDevicesPresent"] === true ||
          (typeof parsed["vaultDeviceCount"] === "number" &&
            parsed["vaultDeviceCount"] > 1);
        const envelopeCount = Array.isArray(parsed["envelopes"])
          ? parsed["envelopes"].length
          : 0;
        const nextCursor =
          typeof parsed["nextCursor"] === "number" &&
          Number.isFinite(parsed["nextCursor"])
            ? parsed["nextCursor"]
            : 0;
        onPullMetadata({ envelopeCount, nextCursor, otherDevicesPresent });
      } catch {
        // Ignore malformed response here; SyncClientV1 surfaces parse errors.
      }
      return new Response(text, {
        headers: res.headers,
        status: res.status,
        statusText: res.statusText,
      });
    };
  }

  #recordsIndicateOtherDevice(
    records: readonly CloudSyncModule.SyncPlaintextRecordV1[],
    saved: CloudSyncSavedV1,
    currentDeviceId: string,
  ): boolean {
    const ownMemberId = vaultMemberRecordId(currentDeviceId);
    const syncProviderKeys = saved.syncProviderKeys === true;
    for (const rec of records) {
      if (
        rec.kind === "vault_manifest" &&
        rec.id.startsWith(VAULT_MEMBER_RECORD_PREFIX) &&
        rec.id !== ownMemberId
      ) {
        return true;
      }
      const recKey = `${rec.kind}:${rec.id}`;
      const prevRev = saved.recordRevisions[recKey] ?? 0;
      const prevDigest = saved.pushedDigests[recKey];
      if (
        rec.kind === "provider_key_vault" &&
        (!syncProviderKeys || isConnectionRecord(rec)) &&
        rec.revision <= prevRev
      ) {
        continue;
      }
      const incomingDigest = digestSyncRecord(rec);
      if (
        rec.revision > prevRev ||
        (prevRev === 0 && prevDigest === undefined) ||
        (prevDigest !== undefined && prevDigest !== incomingDigest)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Lightweight, bounded (5s default) incremental membership check executed
   * ONLY on vault transitions (`disableOnThisComputer`, `setupNewVault`,
   * `connectExistingVault`, `checkSharedVaultBeforeSwitch`) — NEVER inside
   * `status()`.
   *
   * Issues at most 1 single incremental GET (`/v1/sync/pull?namespaceId=...&cursor=<saved.cursor>&limit=20`)
   * instead of downloading the entire vault from cursor 0:
   * - Reads server `otherDevicesPresent` / `vaultDeviceCount > 1`
   * - Decrypts only any new incremental envelopes (`<= 20`) to detect foreign
   *   `vault_manifest:member:<otherDeviceId>` markers or non-self records
   * - Fails closed (`effectiveShared: true`, `soloOwnershipConfirmed: false`)
   *   on timeout, offline, or non-200 without hanging.
   */
  async #verifyVaultMembershipBeforeSwitch(saved: CloudSyncSavedV1): Promise<{
    readonly confirmedShared: boolean;
    readonly effectiveShared: boolean;
    readonly observedEnvelopeCount?: number;
    readonly observedNextCursor?: number;
    readonly saved: CloudSyncSavedV1;
    readonly soloOwnershipConfirmed: boolean;
    readonly unverifiedProbeFailure: boolean;
  }> {
    if (saved.ownerScopeShared === true) {
      return {
        confirmedShared: true,
        effectiveShared: true,
        saved,
        soloOwnershipConfirmed: false,
        unverifiedProbeFailure: false,
      };
    }

    const hasRecoveryKey = Boolean(
      saved.recoveryKey && saved.recoveryKey.trim(),
    );
    const namespaceId = this.#resolveExistingNamespaceId(saved);
    if (!hasRecoveryKey && !namespaceId) {
      // Never connected to a cloud vault yet (local-only ownerSecret scope).
      let cleaned = saved;
      if (saved.ownerScopeSharedUnverified) {
        cleaned = { ...saved, ownerScopeSharedUnverified: false };
        await this.#save(cleaned);
      }
      return {
        confirmedShared: false,
        effectiveShared: false,
        saved: cleaned,
        soloOwnershipConfirmed: true,
        unverifiedProbeFailure: false,
      };
    }

    const channel = this.#options.channel;
    if (!channel) {
      return {
        confirmedShared: false,
        effectiveShared: true,
        saved,
        soloOwnershipConfirmed: false,
        unverifiedProbeFailure: true,
      };
    }

    const paid = await this.#options.getPaidLicence().catch(() => undefined);
    if (!paid) {
      return {
        confirmedShared: false,
        effectiveShared: true,
        saved,
        soloOwnershipConfirmed: false,
        unverifiedProbeFailure: true,
      };
    }

    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutSentinel = Symbol("membership_probe_timeout");

    try {
      const keys =
        hasRecoveryKey && saved.recoveryKey
          ? this.#cloudSync.deriveSyncKeys(saved.recoveryKey)
          : undefined;
      const effectiveNamespaceId = keys?.namespaceId ?? namespaceId;
      if (!effectiveNamespaceId) {
        let cleaned = saved;
        if (saved.ownerScopeSharedUnverified) {
          cleaned = { ...saved, ownerScopeSharedUnverified: false };
          await this.#save(cleaned);
        }
        return {
          confirmedShared: false,
          effectiveShared: false,
          saved: cleaned,
          soloOwnershipConfirmed: true,
          unverifiedProbeFailure: false,
        };
      }

      const startCursor = hasRecoveryKey
        ? Math.max(0, Math.trunc(saved.cursor || 0))
        : Math.max(0, Math.trunc(saved.lastSoloVaultCursor ?? 0));
      const fetcher = this.#options.fetcher ?? fetch;
      const ownerId = this.#resolveExistingOwnerId(saved);
      const pullUrl = `${channel.serviceUrl}/v1/sync/pull?namespaceId=${encodeURIComponent(effectiveNamespaceId)}&cursor=${encodeURIComponent(String(startCursor))}&limit=20`;

      const fetchAndParse = async () => {
        const res = await fetcher(pullUrl, {
          headers: {
            Authorization: `Bearer ${paid.token}`,
            "Content-Type": "application/json",
            "X-Teyrin-Device-Name": this.#deviceName,
            ...(ownerId ? { "X-Teyrin-Owner-Id": ownerId } : {}),
            "X-Teyrin-Platform": this.#platform,
          },
          method: "GET",
          signal: controller.signal,
        });
        if (!res.ok) return undefined;
        return (await res.json()) as Record<string, unknown>;
      };

      const bodyOrTimeout = await Promise.race([
        fetchAndParse(),
        new Promise<typeof timeoutSentinel>((resolve) => {
          timeoutHandle = setTimeout(() => {
            controller.abort();
            resolve(timeoutSentinel);
          }, this.#membershipProbeTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);

      if (bodyOrTimeout === timeoutSentinel || !bodyOrTimeout) {
        return {
          confirmedShared: false,
          effectiveShared: true,
          saved,
          soloOwnershipConfirmed: false,
          unverifiedProbeFailure: true,
        };
      }

      const body = bodyOrTimeout;
      const otherDevicesPresent =
        body["otherDevicesPresent"] === true ||
        (typeof body["vaultDeviceCount"] === "number" &&
          body["vaultDeviceCount"] > 1);
      const rawEnvelopes = Array.isArray(body["envelopes"])
        ? body["envelopes"]
        : [];
      const envelopeCount = rawEnvelopes.length;
      const nextCursor =
        typeof body["nextCursor"] === "number" &&
        Number.isFinite(body["nextCursor"])
          ? body["nextCursor"]
          : startCursor;
      const hasMore = body["hasMore"] === true;

      if (keys) {
        const decryptedRecords: CloudSyncModule.SyncPlaintextRecordV1[] = [];
        let decryptFailed = false;
        for (const rawEnv of rawEnvelopes) {
          try {
            decryptedRecords.push(
              this.#cloudSync.decryptSyncRecord(
                keys,
                rawEnv as Parameters<
                  typeof CloudSyncModule.decryptSyncRecord
                >[1],
              ),
            );
          } catch {
            decryptFailed = true;
            break;
          }
        }
        const recordsFromOther =
          decryptFailed ||
          this.#recordsIndicateOtherDevice(
            decryptedRecords,
            saved,
            paid.deviceId,
          );
        if (otherDevicesPresent || recordsFromOther) {
          if (otherDevicesPresent || (!decryptFailed && recordsFromOther)) {
            const updated: CloudSyncSavedV1 = {
              ...saved,
              ownerScopeShared: true,
              ownerScopeSharedUnverified: false,
            };
            await this.#save(updated);
            return {
              confirmedShared: true,
              effectiveShared: true,
              observedEnvelopeCount: envelopeCount,
              observedNextCursor: nextCursor,
              saved: updated,
              soloOwnershipConfirmed: false,
              unverifiedProbeFailure: false,
            };
          }
          return {
            confirmedShared: false,
            effectiveShared: true,
            observedEnvelopeCount: envelopeCount,
            observedNextCursor: nextCursor,
            saved,
            soloOwnershipConfirmed: false,
            unverifiedProbeFailure: true,
          };
        }
        let cleaned = saved;
        if (saved.ownerScopeSharedUnverified) {
          cleaned = { ...saved, ownerScopeSharedUnverified: false };
          await this.#save(cleaned);
        }
        return {
          confirmedShared: false,
          effectiveShared: false,
          observedEnvelopeCount: envelopeCount,
          observedNextCursor: nextCursor,
          saved: cleaned,
          soloOwnershipConfirmed: true,
          unverifiedProbeFailure: false,
        };
      }

      // Disabled computer probing previous solo namespaceId:
      const cannotEstablishBaseline =
        saved.lastSoloVaultCursor === undefined &&
        saved.lastSoloVaultEnvelopeCount === undefined &&
        envelopeCount > 0;
      const vaultChangedSinceSoloDisable =
        (saved.lastSoloVaultCursor !== undefined &&
          (envelopeCount > 0 || nextCursor > saved.lastSoloVaultCursor)) ||
        (saved.lastSoloVaultCursor === undefined &&
          saved.lastSoloVaultEnvelopeCount !== undefined &&
          envelopeCount > saved.lastSoloVaultEnvelopeCount);
      if (otherDevicesPresent || vaultChangedSinceSoloDisable) {
        const updated: CloudSyncSavedV1 = {
          ...saved,
          ownerScopeShared: true,
          ownerScopeSharedUnverified: false,
        };
        await this.#save(updated);
        return {
          confirmedShared: true,
          effectiveShared: true,
          observedEnvelopeCount: envelopeCount,
          observedNextCursor: nextCursor,
          saved: updated,
          soloOwnershipConfirmed: false,
          unverifiedProbeFailure: false,
        };
      }
      if (cannotEstablishBaseline || hasMore) {
        return {
          confirmedShared: false,
          effectiveShared: true,
          observedEnvelopeCount: envelopeCount,
          observedNextCursor: nextCursor,
          saved,
          soloOwnershipConfirmed: false,
          unverifiedProbeFailure: true,
        };
      }
      let cleaned = saved;
      if (saved.ownerScopeSharedUnverified) {
        cleaned = { ...saved, ownerScopeSharedUnverified: false };
        await this.#save(cleaned);
      }
      return {
        confirmedShared: false,
        effectiveShared: false,
        observedEnvelopeCount: envelopeCount,
        observedNextCursor: nextCursor,
        saved: cleaned,
        soloOwnershipConfirmed: true,
        unverifiedProbeFailure: false,
      };
    } catch {
      return {
        confirmedShared: false,
        effectiveShared: true,
        saved,
        soloOwnershipConfirmed: false,
        unverifiedProbeFailure: true,
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async #migrateOwnerBeforeSwitch(
    existing: CloudSyncSavedV1,
    targetOwnerId: string,
    channel: SyncChannelV1,
    paid: CloudSyncPaidLicenceV1,
    options?: {
      readonly migrateSharedConnectors?: boolean;
      readonly soloOwnershipConfirmed?: boolean;
    },
  ): Promise<{ readonly migrated: boolean }> {
    // Finding 1 & Finding 4: Only auto-migrate connectors/briefings when moving
    // from a confirmed-solo private owner (`ownerScopeShared !== true` AND
    // `soloOwnershipConfirmed !== false`). When leaving a shared vault or when
    // solo ownership could not be established, NEVER steal shared connectors
    // away from other devices unless the caller explicitly confirmed
    // `migrateSharedConnectors: true`.
    const requiresExplicitConfirm =
      existing.ownerScopeShared === true ||
      options?.soloOwnershipConfirmed === false;
    if (requiresExplicitConfirm && options?.migrateSharedConnectors !== true) {
      return { migrated: false };
    }

    const sourceOwnerIds: string[] = [];
    const primaryFromOwnerId = this.#resolveExistingOwnerId(existing);
    if (primaryFromOwnerId && primaryFromOwnerId !== targetOwnerId) {
      sourceOwnerIds.push(primaryFromOwnerId);
    }
    // If an earlier private setup was interrupted after migrating connectors
    // to a pending recovery key and the owner now connects to a different
    // vault instead of retrying setup, also migrate from that pending key's
    // unshared ownerId so connectors are never stranded.
    if (
      existing.ownerScopeShared !== true &&
      existing.pendingSetupRecoveryKey?.trim()
    ) {
      try {
        const pendingOwnerId = deriveCloudOwnerId(
          existing.pendingSetupRecoveryKey,
        );
        if (
          pendingOwnerId !== targetOwnerId &&
          !sourceOwnerIds.includes(pendingOwnerId)
        ) {
          sourceOwnerIds.push(pendingOwnerId);
        }
      } catch {
        // Ignore malformed pending key.
      }
    }

    if (sourceOwnerIds.length === 0) {
      return { migrated: false };
    }

    const hasPromotedConnectors =
      Object.keys(existing.promotedConnectors ?? {}).length > 0;
    let migratedAny = false;
    for (const fromOwnerId of sourceOwnerIds) {
      try {
        await migrateCloudOwner({
          deviceName: this.#deviceName,
          ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
          fromOwnerId,
          licenceToken: paid.token,
          platform: this.#platform,
          serviceUrl: channel.serviceUrl,
          targetOwnerId,
        });
        migratedAny = true;
      } catch (error) {
        if (
          error instanceof CloudOwnerMigrateError &&
          (error.status === 404 || error.status === 405 || error.status === 501)
        ) {
          if (!hasPromotedConnectors) {
            continue;
          }
          throw new CloudOwnerMigrateError(
            error.status,
            "Cloud Sync on your server needs an update before cloud connections can be moved.",
            error.code,
          );
        }
        throw error;
      }
    }
    return { migrated: migratedAny };
  }

  async #inspectLeftBehindVault(
    previousOwnerId: string,
    channel: SyncChannelV1,
    paid: CloudSyncPaidLicenceV1,
    existing: CloudSyncSavedV1,
  ): Promise<CloudSyncLeftBehindVaultSummaryV1> {
    const [remoteConnectors, remoteBriefings] = await Promise.all([
      listPromotedCloudConnectors({
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        licenceToken: paid.token,
        ownerId: previousOwnerId,
        platform: this.#platform,
        serviceUrl: channel.serviceUrl,
      }).catch(() => undefined),
      listCloudBriefings({
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        licenceToken: paid.token,
        ownerId: previousOwnerId,
        platform: this.#platform,
        serviceUrl: channel.serviceUrl,
      }).catch(() => undefined),
    ]);
    const connectorCount =
      remoteConnectors !== undefined
        ? remoteConnectors.filter((c) => c.enabled !== false).length
        : Object.keys(existing.promotedConnectors ?? {}).length;
    const briefingCount =
      remoteBriefings !== undefined
        ? remoteBriefings.briefings.filter((b) => b.enabled !== false).length
        : 0;
    return { briefingCount, connectorCount };
  }

  /** Persists a promoted cloud connector binding in encrypted main-process state. */
  public recordPromotedCloudConnector(
    binding: PromotedCloudConnectorBindingV1,
  ): Promise<void> {
    return this.#inTurn(async () => {
      const connectorId = normalizeCloudConnectorId(binding.connectorId);
      const saved = await this.#load();
      const promotedConnectors = {
        ...(saved.promotedConnectors ?? {}),
        [connectorId]: {
          ...binding,
          connectorId,
        },
      };
      await this.#save({
        ...saved,
        promotedConnectors,
      });
      this.#tokenVault.invalidate(connectorId);
    });
  }

  /** What the owner chose to share with their phone while this is off. */
  public readConnectionSharing(): Promise<ConnectionSharingChoiceV1> {
    return this.#inTurn(
      async () => (await this.#load()).connectionSharing ?? NOT_SHARING,
    );
  }

  public saveConnectionSharing(
    connectionSharing: ConnectionSharingChoiceV1,
  ): Promise<void> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const turnedOn =
        connectionSharing.all && saved.connectionSharing?.all !== true;
      await this.#save({
        ...saved,
        connectionSharing,
        ...(turnedOn && saved.carried
          ? { carried: { ...saved.carried, leftOut: [] } }
          : {}),
      });
    });
  }

  /** Removes a promoted cloud connector binding and clears its cached access token. */
  public removePromotedCloudConnector(connectorId: string): Promise<void> {
    return this.#inTurn(async () => {
      const normalized = normalizeCloudConnectorId(connectorId);
      const saved = await this.#load();
      const promotedConnectors = { ...(saved.promotedConnectors ?? {}) };
      delete promotedConnectors[normalized];
      await this.#save({
        ...saved,
        promotedConnectors,
      });
      this.#tokenVault.invalidate(normalized);
    });
  }

  /** Reads one persisted promoted cloud connector binding, if present. */
  public getPromotedCloudConnector(
    connectorId: string,
  ): Promise<PromotedCloudConnectorBindingV1 | undefined> {
    return this.#inTurn(async () => {
      const normalized = normalizeCloudConnectorId(connectorId);
      const saved = await this.#load();
      return saved.promotedConnectors?.[normalized];
    });
  }

  /** Lists all locally persisted promoted cloud connector bindings. */
  public listPersistedPromotedCloudConnectors(): Promise<
    readonly PromotedCloudConnectorBindingV1[]
  > {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      return Object.values(saved.promotedConnectors ?? {});
    });
  }

  /**
   * Reconciles locally persisted promoted connector bindings against an
   * authoritative server listing from `GET /v1/cloud-connectors` while
   * preserving local `mcpServerId` mappings. Returns those that this owner
   * shared from here and has since removed somewhere else.
   */
  public reconcilePromotedCloudConnectors(
    remote: readonly PromotedCloudConnectorViewV1[],
    ownerId?: string,
    isSameAccount: (copy: PromotedCloudConnectorViewV1) => boolean = () => true,
  ): Promise<readonly string[]> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const prev = saved.promotedConnectors ?? {};
      const next: Record<string, PromotedCloudConnectorBindingV1> = {};
      const remoteActiveIds = new Set<string>();
      for (const item of remote) {
        if (!item.enabled) continue;
        let id: string;
        try {
          id = normalizeCloudConnectorId(item.connectorId);
        } catch {
          continue;
        }
        remoteActiveIds.add(id);
        const existing = prev[id];
        const isFromHere = Boolean(existing?.mcpServerId ?? existing?.ownerId);
        // GitHub and Microsoft are looked up by name alone. A copy another
        // computer made may be for a different account from the one signed in
        // here, and must never stand in for it.
        const isKnownToFit =
          isFromHere || existing?.carried === true || isSameAccount(item);
        next[id] = {
          connectorId: id,
          ...(existing?.mcpServerId
            ? { mcpServerId: existing.mcpServerId }
            : {}),
          ...(existing?.ownerId ? { ownerId: existing.ownerId } : {}),
          ...(existing?.carried ? { carried: true } : {}),
          ...(existing?.connectionId
            ? { connectionId: existing.connectionId }
            : {}),
          providerKind: item.providerKind,
          updatedAt: item.updatedAt,
          usesCloudTokenVault:
            isKnownToFit &&
            (existing?.usesCloudTokenVault === true ||
              item.hasRefreshToken === true),
        };
      }
      const gone = Object.keys(prev).filter((id) => !remoteActiveIds.has(id));
      for (const oldId of gone) this.#tokenVault.invalidate(oldId);
      await this.#save({
        ...saved,
        promotedConnectors: next,
      });
      // Under another owner they are still there, just not in this list.
      return gone.filter((id) => ownerId && prev[id]?.ownerId === ownerId);
    });
  }

  /**
   * Returns locally persisted Cloud Sync status immediately with ZERO network
   * calls and ZERO bytes downloaded so opening Settings never stalls or pulls
   * the remote vault.
   */
  public status(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const loaded = await this.#load();
      return this.#buildStatus(loaded);
    });
  }

  /**
   * Lightweight, bounded incremental check invoked right before the user starts
   * switching vaults (`Create new sync vault` or `Connect existing vault`) so
   * the UI can prompt before leaving a shared vault without downloading full history.
   */
  public checkSharedVaultBeforeSwitch(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const loaded = await this.#load();
      const verified = await this.#verifyVaultMembershipBeforeSwitch(loaded);
      if (
        verified.unverifiedProbeFailure &&
        verified.saved.ownerScopeSharedUnverified !== true
      ) {
        const updated: CloudSyncSavedV1 = {
          ...verified.saved,
          ownerScopeSharedUnverified: true,
        };
        await this.#save(updated);
        return this.#buildStatus(updated);
      }
      return this.#buildStatus(verified.saved);
    });
  }

  public setupNewVault(options?: {
    readonly migrateSharedConnectors?: boolean;
  }): Promise<{
    readonly recoveryKey: string;
    readonly status: CloudSyncStatusViewV1;
    readonly syncResult: CloudSyncRunResultV1;
  }> {
    return this.#inTurn(() => this.#setupNewVaultUnlocked(options));
  }

  /**
   * Creates the encrypted sync vault once someone has subscribed, so there is
   * nothing to set up. Leaves it alone when they turned sync off here, or when
   * another device on the plan already has one: a second vault would split
   * their chats. Finishes a setup that was cut short. Never throws.
   */
  public autoSetupOnFirstSubscription(): Promise<{
    readonly autoEnabled: boolean;
    readonly status: CloudSyncStatusViewV1;
  }> {
    return this.#inTurn(async () => {
      const loaded = await this.#load();
      if (!this.#options.channel) {
        return { autoEnabled: false, status: await this.#buildStatus(loaded) };
      }
      const paid = await this.#options.getPaidLicence().catch(() => undefined);
      if (!paid) {
        return { autoEnabled: false, status: await this.#buildStatus(loaded) };
      }
      if (loaded.enabled && loaded.recoveryKey) {
        return { autoEnabled: false, status: await this.#buildStatus(loaded) };
      }
      if (loaded.manuallyDisabled === true || loaded.planAgreed !== true) {
        return { autoEnabled: false, status: await this.#buildStatus(loaded) };
      }
      const verified = await this.#verifyVaultMembershipBeforeSwitch(loaded);
      if (
        verified.saved.ownerScopeShared === true ||
        verified.effectiveShared ||
        verified.unverifiedProbeFailure
      ) {
        return {
          autoEnabled: false,
          status: await this.#buildStatus(verified.saved),
        };
      }
      // On a team plan the other devices are other people's.
      const hasOtherActiveDevice =
        paid.planId === "business"
          ? "no"
          : await this.#hasOtherActiveRemoteDevice(this.#options.channel, paid);
      this.#chatsOnAnotherDevice = hasOtherActiveDevice === "yes";
      if (hasOtherActiveDevice !== "no") {
        return {
          autoEnabled: false,
          status: await this.#buildStatus(verified.saved),
        };
      }
      try {
        const result = await this.#setupNewVaultUnlocked({
          markRecoveryKeyBackupPending: true,
        });
        return { autoEnabled: true, status: result.status };
      } catch {
        const latest = await this.#load();
        return { autoEnabled: false, status: await this.#buildStatus(latest) };
      }
    });
  }

  /**
   * Subscribing is the yes: from here sync, AI model keys and connections look
   * after themselves. Asked once, so anything turned off later stays off.
   * `everything` is for people who subscribed before the plan said this and
   * have now said yes, whatever was switched off before.
   */
  public agreeToPlan(options?: {
    readonly everything?: boolean;
  }): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const everything = options?.everything === true;
      if (saved.planAgreed && !everything) return this.#buildStatus(saved);
      const next: CloudSyncSavedV1 = {
        ...saved,
        connectionSharing:
          saved.connectionSharing && !everything
            ? saved.connectionSharing
            : { ...(saved.connectionSharing ?? NOT_SHARING), all: true },
        // Keys other devices saved earlier were skipped, so read from the start.
        ...(saved.enabled && saved.syncProviderKeys !== true
          ? { cursor: 0 }
          : {}),
        ...(everything ? { manuallyDisabled: false } : {}),
        planAgreed: true,
        syncProviderKeys: true,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  /** "Not now", from someone who subscribed before the plan said this. */
  public declinePlanExtras(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const next: CloudSyncSavedV1 = {
        ...saved,
        connectionSharing: saved.connectionSharing ?? NOT_SHARING,
        planAgreed: true,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  /** Whether this computer already opens the chats that this key opens. */
  public hasRecoveryKey(recoveryKey: string): Promise<boolean> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      return (
        saved.enabled &&
        saved.recoveryKey === normalizeRecoveryKeyInput(recoveryKey)
      );
    });
  }

  public hasAgreedToPlan(): Promise<boolean> {
    return this.#inTurn(async () => (await this.#load()).planAgreed === true);
  }

  /**
   * True the first time for each paired phone once the owner has subscribed.
   * A phone that asks again is one the owner is asked about.
   */
  public linkPhoneOnce(deviceId: string): Promise<boolean> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const linked = saved.phonesLinked ?? [];
      if (saved.planAgreed !== true || linked.includes(deviceId)) return false;
      await this.#save({
        ...saved,
        phonesLinked: [...linked, deviceId].slice(-MAX_LINKED_PHONES),
      });
      return true;
    });
  }

  public acknowledgeRecoveryKeyBackup(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      if (!saved.recoveryKeyBackupPending) {
        return this.#buildStatus(saved);
      }
      const next: CloudSyncSavedV1 = {
        ...saved,
        recoveryKeyBackupPending: false,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  async #hasOtherActiveRemoteDevice(
    channel: SyncChannelV1,
    paid: CloudSyncPaidLicenceV1,
  ): Promise<"no" | "unknown" | "yes"> {
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutSentinel = Symbol("auto_setup_devices_timeout");
    try {
      const fetcher = this.#options.fetcher ?? fetch;
      const fetchDevices = async () => {
        const res = await fetcher(`${channel.serviceUrl}/v1/sync/devices`, {
          headers: {
            Authorization: `Bearer ${paid.token}`,
            "Content-Type": "application/json",
            "X-Teyrin-Device-Name": this.#deviceName,
            "X-Teyrin-Platform": this.#platform,
          },
          method: "GET",
          signal: controller.signal,
        });
        if (!res.ok) return undefined;
        return (await res.json()) as {
          readonly devices?: readonly {
            readonly deviceId?: unknown;
            readonly revoked?: unknown;
          }[];
        };
      };
      const result = await Promise.race([
        fetchDevices(),
        new Promise<typeof timeoutSentinel>((resolve) => {
          timeoutHandle = setTimeout(() => {
            controller.abort();
            resolve(timeoutSentinel);
          }, this.#membershipProbeTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
      if (
        result === timeoutSentinel ||
        !result ||
        !Array.isArray(result.devices)
      ) {
        // Fail closed when the server cannot confirm no other device exists.
        return "unknown";
      }
      return result.devices.some(
        (device) =>
          device.revoked !== true &&
          typeof device.deviceId === "string" &&
          device.deviceId !== paid.deviceId,
      )
        ? "yes"
        : "no";
    } catch {
      return "unknown";
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async #setupNewVaultUnlocked(options?: {
    readonly markRecoveryKeyBackupPending?: boolean;
    readonly migrateSharedConnectors?: boolean;
  }): Promise<{
    readonly recoveryKey: string;
    readonly status: CloudSyncStatusViewV1;
    readonly syncResult: CloudSyncRunResultV1;
  }> {
    const loaded = await this.#load();
    const channel = this.#requireChannel();
    const paid = await this.#requirePaidLicence();
    const verified = await this.#verifyVaultMembershipBeforeSwitch(loaded);
    const existing = verified.saved;
    const effectiveShared =
      existing.ownerScopeShared === true || verified.effectiveShared;

    // Finding 2: Persist a newly generated recovery key encrypted inside
    // `cloud-sync.enc` as `pendingSetupRecoveryKey` BEFORE calling
    // `/v1/cloud-owner/migrate` or pushing the first sync record. If setup
    // is interrupted at any step and retried, resume with that exact same
    // key instead of abandoning already-migrated connectors under a lost key.
    let recoveryKey: string | undefined;
    let keys: CloudSyncModule.DerivedSyncKeysV1 | undefined;
    if (existing.pendingSetupRecoveryKey) {
      try {
        const candidate = normalizeRecoveryKeyInput(
          existing.pendingSetupRecoveryKey,
        );
        keys = this.#cloudSync.deriveSyncKeys(candidate);
        recoveryKey = candidate;
      } catch {
        recoveryKey = undefined;
        keys = undefined;
      }
    }
    if (!recoveryKey || !keys) {
      recoveryKey = this.#cloudSync.generateSyncRecoveryKey();
      keys = this.#cloudSync.deriveSyncKeys(recoveryKey);
      await this.#save({
        ...existing,
        pendingSetupRecoveryKey: recoveryKey,
      });
    }
    const targetOwnerId = deriveCloudOwnerId(recoveryKey);

    // Finding 1, 2 & 4: Migrate existing connectors/briefings ONLY when solo
    // ownership is confirmed, unless the caller explicitly passed
    // `migrateSharedConnectors: true`.
    const migration = await this.#migrateOwnerBeforeSwitch(
      existing,
      targetOwnerId,
      channel,
      paid,
      {
        ...(options?.migrateSharedConnectors !== undefined
          ? { migrateSharedConnectors: options.migrateSharedConnectors }
          : {}),
        soloOwnershipConfirmed: verified.soloOwnershipConfirmed,
      },
    );

    const client = new this.#cloudSync.SyncClientV1({
      baseUrl: channel.serviceUrl,
      deviceName: this.#deviceName,
      ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
      keys,
      licenceToken: paid.token,
      platform: this.#platform,
    });

    // Push an encrypted vault manifest AND this device's encrypted membership
    // record so other computers can verify both that the vault exists and who
    // has joined it (even before any chats exist).
    const nowIso = new Date(this.#now()).toISOString();
    const manifestPayload = { createdAt: nowIso, version: 1 };
    const memberId = vaultMemberRecordId(paid.deviceId);
    const memberPayload = { joinedAt: nowIso, version: 1 };
    await client.push([
      {
        id: VAULT_MANIFEST_RECORD_ID,
        kind: "vault_manifest",
        payload: manifestPayload,
        revision: 1,
        updatedAt: nowIso,
      },
      {
        id: memberId,
        kind: "vault_manifest",
        payload: memberPayload,
        revision: 1,
        updatedAt: nowIso,
      },
    ]);

    const existingOwnerId = this.#resolveExistingOwnerId(existing);
    const declinedSharedMigration =
      effectiveShared &&
      options?.migrateSharedConnectors !== true &&
      Boolean(existingOwnerId && existingOwnerId !== targetOwnerId);
    const leftBehindVaultSummary =
      declinedSharedMigration && existingOwnerId
        ? await this.#inspectLeftBehindVault(
            existingOwnerId,
            channel,
            paid,
            existing,
          )
        : undefined;
    const keepPromotedConnectors =
      migration.migrated ||
      !effectiveShared ||
      existingOwnerId === targetOwnerId;

    const initial: CloudSyncSavedV1 = {
      activeOwnerId: targetOwnerId,
      ...(existing.conversationTaint
        ? { conversationTaint: existing.conversationTaint }
        : {}),
      cursor: 0,
      enabled: true,
      lastNamespaceId: keys.namespaceId,
      ...(leftBehindVaultSummary ? { leftBehindVaultSummary } : {}),
      // Finding 2: A brand-new vault starts unshared (`false`) until another
      // device actually joins!
      ownerScopeShared: false,
      ...(existing.ownerSecret ? { ownerSecret: existing.ownerSecret } : {}),
      // Clear pendingSetupRecoveryKey ONLY after #syncUnlocked completes.
      pendingSetupRecoveryKey: recoveryKey,
      phoneWakeAlerts: true,
      ...(declinedSharedMigration && existingOwnerId
        ? { previousSharedOwnerId: existingOwnerId }
        : {}),
      projectIdMap: {},
      ...(keepPromotedConnectors && existing.promotedConnectors
        ? { promotedConnectors: existing.promotedConnectors }
        : {}),
      ...(keepPromotedConnectors && existing.connectionSharing
        ? { connectionSharing: existing.connectionSharing }
        : {}),
      ...planChoices(existing),
      pushedDigests: {
        [`vault_manifest:${VAULT_MANIFEST_RECORD_ID}`]:
          digestPayload(manifestPayload),
        [`vault_manifest:${memberId}`]: digestPayload(memberPayload),
      },
      recordRevisions: {
        [`vault_manifest:${VAULT_MANIFEST_RECORD_ID}`]: 1,
        [`vault_manifest:${memberId}`]: 1,
      },
      recoveryKey,
      ...(options?.markRecoveryKeyBackupPending
        ? { recoveryKeyBackupPending: true }
        : {}),
      schemaVersion: 1,
      syncDeletions: true,
      syncedProjects: {},
    };
    await this.#save(initial);
    this.#tokenVault.invalidateAll();
    const syncResult = await this.#syncUnlocked(initial);
    return {
      recoveryKey,
      status: syncResult.status,
      syncResult,
    };
  }

  public connectExistingVault(
    rawRecoveryKey: string,
    options?: { readonly migrateSharedConnectors?: boolean },
  ): Promise<{
    readonly status: CloudSyncStatusViewV1;
    readonly syncResult: CloudSyncRunResultV1;
  }> {
    return this.#inTurn(async () => {
      const loaded = await this.#load();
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

      const targetOwnerId = deriveCloudOwnerId(recoveryKey);
      const currentOwnerId = this.#resolveExistingOwnerId(loaded);
      const verified =
        currentOwnerId && currentOwnerId !== targetOwnerId
          ? await this.#verifyVaultMembershipBeforeSwitch(loaded)
          : {
              effectiveShared: loaded.ownerScopeShared === true,
              saved: loaded,
              soloOwnershipConfirmed: loaded.ownerScopeShared !== true,
            };
      const existing = verified.saved;
      const effectiveShared =
        existing.ownerScopeShared === true || verified.effectiveShared;

      // Finding 1, 2 & 4: Migrate existing connectors/briefings ONLY when solo
      // ownership is confirmed, unless the caller explicitly passed
      // `migrateSharedConnectors: true`.
      const migration = await this.#migrateOwnerBeforeSwitch(
        existing,
        targetOwnerId,
        channel,
        paid,
        {
          ...(options?.migrateSharedConnectors !== undefined
            ? { migrateSharedConnectors: options.migrateSharedConnectors }
            : {}),
          soloOwnershipConfirmed: verified.soloOwnershipConfirmed,
        },
      );

      // Immediately push this joining device's E2EE membership marker so the
      // vault creator and other members detect membership even with 0 chats!
      const nowIso = new Date(this.#now()).toISOString();
      const memberId = vaultMemberRecordId(paid.deviceId);
      const existingMemberRecord = probePull.records.find(
        (rec) => rec.kind === "vault_manifest" && rec.id === memberId,
      );
      const memberRevision = (existingMemberRecord?.revision ?? 0) + 1;
      const memberPayload = { joinedAt: nowIso, version: 1 };
      await probeClient.push([
        {
          id: memberId,
          kind: "vault_manifest",
          payload: memberPayload,
          revision: memberRevision,
          updatedAt: nowIso,
        },
      ]);

      const existingOwnerId = this.#resolveExistingOwnerId(existing);
      const declinedSharedMigration =
        effectiveShared &&
        options?.migrateSharedConnectors !== true &&
        Boolean(existingOwnerId && existingOwnerId !== targetOwnerId);
      const leftBehindVaultSummary =
        declinedSharedMigration && existingOwnerId
          ? await this.#inspectLeftBehindVault(
              existingOwnerId,
              channel,
              paid,
              existing,
            )
          : undefined;
      const keepPromotedConnectors =
        migration.migrated ||
        !effectiveShared ||
        existingOwnerId === targetOwnerId;

      const initial: CloudSyncSavedV1 = {
        activeOwnerId: targetOwnerId,
        ...(existing.conversationTaint
          ? { conversationTaint: existing.conversationTaint }
          : {}),
        cursor: 0,
        enabled: true,
        lastNamespaceId: keys.namespaceId,
        ...(leftBehindVaultSummary ? { leftBehindVaultSummary } : {}),
        // Joining an existing vault created on another device means 2+ devices
        // now share this vault (after migrating unshared connectors above).
        ownerScopeShared: true,
        ...(existing.ownerSecret ? { ownerSecret: existing.ownerSecret } : {}),
        phoneWakeAlerts: true,
        ...(declinedSharedMigration && existingOwnerId
          ? { previousSharedOwnerId: existingOwnerId }
          : {}),
        projectIdMap: {},
        ...(keepPromotedConnectors && existing.promotedConnectors
          ? { promotedConnectors: existing.promotedConnectors }
          : {}),
        ...(keepPromotedConnectors && existing.connectionSharing
          ? { connectionSharing: existing.connectionSharing }
          : {}),
        ...planChoices(existing),
        pushedDigests: {
          [`vault_manifest:${memberId}`]: digestPayload(memberPayload),
        },
        recordRevisions: {
          [`vault_manifest:${memberId}`]: memberRevision,
        },
        recoveryKey,
        schemaVersion: 1,
        syncDeletions: true,
        syncedProjects: {},
      };
      await this.#save(initial);
      this.#tokenVault.invalidateAll();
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
      if (saved.recoveryKeyBackupPending) {
        await this.#save({
          ...saved,
          recoveryKeyBackupPending: false,
        });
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
   * Enables or disables zero-content wake pings sent to linked phones when
   * Desktop needs an approval or finishes a long-running task. Defaults to on
   * when Cloud Sync is enabled.
   */
  public setPhoneWakeAlerts(enabled: boolean): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const next: CloudSyncSavedV1 = {
        ...saved,
        phoneWakeAlerts: enabled,
      };
      await this.#save(next);
      return this.#buildStatus(next);
    });
  }

  /**
   * Returns persisted metadata for inbound E2EE `kind: "project"` records
   * (including mobile `proj_<24 hex>` projects and their `conversationIds`).
   */
  public listSyncedProjects(options?: {
    readonly includeDeleted?: boolean;
  }): Promise<readonly CloudSyncSyncedProjectMetadataV1[]> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const entries = Object.values(saved.syncedProjects ?? {});
      if (options?.includeDeleted === true) return entries;
      return entries.filter((entry) => entry.deleted !== true);
    });
  }

  /**
   * Best-effort, non-blocking zero-content mobile push wake ping (`POST /v1/push/notify`).
   * Runs outside the sync mutex so it never delays local execution or sync,
   * respects the user's `phoneWakeAlerts` opt-out, deduplicates repeated IDs,
   * and NEVER includes prompts, file names, diffs, emails, or secrets.
   */
  public async notifyMobileWake(
    kind: "approval_needed" | "task_finished",
    targetId?: string,
  ): Promise<CloudPushNotifyResultV1> {
    const channel = this.#options.channel;
    if (!channel) {
      return { ok: false, reason: "channel_unavailable", skipped: true };
    }
    try {
      const saved = await this.#load();
      if (!saved.enabled || !saved.recoveryKey) {
        return { ok: false, reason: "cloud_sync_disabled", skipped: true };
      }
      if (saved.phoneWakeAlerts === false) {
        return { ok: false, reason: "phone_wake_disabled", skipped: true };
      }
      const paid = await this.#options.getPaidLicence().catch(() => undefined);
      if (!paid) {
        return { ok: false, reason: "not_signed_in", skipped: true };
      }
      if (!this.#pushDeduplicator.claim(kind, targetId)) {
        return { ok: false, reason: "duplicate_suppressed", skipped: true };
      }
      const ownerId = deriveCloudOwnerId(saved.recoveryKey);
      return await sendZeroContentMobilePush({
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        kind,
        licenceToken: paid.token,
        ownerId,
        platform: this.#platform,
        serviceUrl: channel.serviceUrl,
        ...(targetId !== undefined ? { targetId } : {}),
      });
    } catch {
      return { ok: false, reason: "notify_failed" };
    }
  }

  /**
   * Turns zero-knowledge syncing of approved AI model provider API keys on or
   * off for this computer. When enabled, triggers a full pull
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

  /**
   * Cheap enough to repeat while the owner is working: a full sync runs only if
   * something changed here or another device has sent something. Says whether
   * this computer is now up to date.
   */
  public async catchUp(changedHere: boolean): Promise<boolean> {
    try {
      if (!changedHere) {
        const saved = await this.#load();
        if (!saved.enabled || !saved.recoveryKey) return true;
        const { client } = await this.#makeClient(saved);
        if (!(await client.hasNews(saved.cursor))) return true;
      }
      return (await this.syncIfEnabled()) !== undefined;
    } catch {
      return false;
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
        {
          conversationTaint: { ...(saved.conversationTaint ?? {}) },
          includeDeletions: false,
        },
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
          ...saved,
          ...(oldest ? { oldestRestorePointAt: oldest } : {}),
        };
        if (!oldest) {
          delete (nextSaved as { oldestRestorePointAt?: string })
            .oldestRestorePointAt;
        }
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
          ...saved,
          ...(oldest ? { oldestRestorePointAt: oldest } : {}),
        };
        if (!oldest) {
          delete (nextSaved as { oldestRestorePointAt?: string })
            .oldestRestorePointAt;
        }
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
      const syncedProjects: Record<string, CloudSyncSyncedProjectMetadataV1> = {
        ...(saved.syncedProjects ?? {}),
      };
      const conversationTaint: Record<string, CloudSyncConversationTaintV1> = {
        ...(saved.conversationTaint ?? {}),
      };
      const applied = await this.#applyRecords(
        records,
        projectIdMap,
        syncedProjects,
        {
          applyRemoteDeletions: false,
          conversationTaint,
          mode: "restore",
        },
      );
      await this.#save({
        ...saved,
        ...(Object.keys(conversationTaint).length > 0
          ? { conversationTaint }
          : {}),
        projectIdMap,
        syncedProjects,
      });
      if (applied.dataChanged) {
        this.#options.dataBridge.onDataChanged?.();
      }
      return {
        conflicts: applied.conflicts,
        restoredConversations: applied.conversations,
        ...(applied.memories > 0 ? { restoredMemories: applied.memories } : {}),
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
      const loaded = await this.#load();
      const verified = await this.#verifyVaultMembershipBeforeSwitch(loaded);
      const existing = verified.saved;
      // Finding 2: Preserve the last active one-way SHA-256 ownerId (NOT the
      // recovery key) and namespaceId when turning Cloud Sync off so active
      // cloud connectors and briefings remain accessible, manageable, and
      // revocable without silently switching to a different ownerId!
      const preservedOwnerId = this.#resolveExistingOwnerId(existing);
      const preservedNamespaceId = this.#resolveExistingNamespaceId(existing);
      const isConfirmedShared =
        existing.ownerScopeShared === true || verified.confirmedShared;
      const isUnverified =
        !isConfirmedShared && verified.unverifiedProbeFailure;
      const soloBaselineCursor = !isConfirmedShared
        ? (verified.observedNextCursor ??
          existing.lastSoloVaultCursor ??
          (existing.cursor > 0 ? existing.cursor : undefined))
        : undefined;
      const soloBaselineCount = !isConfirmedShared
        ? (verified.observedEnvelopeCount ??
          existing.lastSoloVaultEnvelopeCount)
        : undefined;
      const cleared: CloudSyncSavedV1 = {
        ...this.#emptySaved(),
        ...(preservedOwnerId ? { activeOwnerId: preservedOwnerId } : {}),
        ...(existing.conversationTaint
          ? { conversationTaint: existing.conversationTaint }
          : {}),
        ...(preservedNamespaceId
          ? { lastNamespaceId: preservedNamespaceId }
          : {}),
        ...(soloBaselineCursor !== undefined
          ? { lastSoloVaultCursor: soloBaselineCursor }
          : {}),
        ...(soloBaselineCount !== undefined
          ? { lastSoloVaultEnvelopeCount: soloBaselineCount }
          : {}),
        ...(existing.leftBehindVaultSummary
          ? { leftBehindVaultSummary: existing.leftBehindVaultSummary }
          : {}),
        manuallyDisabled: true,
        // Distinguish confirmed multi-device sharing from temporary probe
        // failure on a bad connection (`ownerScopeSharedUnverified: true`).
        ownerScopeShared: isConfirmedShared,
        ...(isUnverified ? { ownerScopeSharedUnverified: true } : {}),
        ...(existing.ownerSecret ? { ownerSecret: existing.ownerSecret } : {}),
        ...(existing.previousSharedOwnerId
          ? { previousSharedOwnerId: existing.previousSharedOwnerId }
          : {}),
        ...(existing.promotedConnectors
          ? { promotedConnectors: existing.promotedConnectors }
          : {}),
        ...(existing.connectionSharing
          ? { connectionSharing: existing.connectionSharing }
          : {}),
        ...planChoices(existing),
      };
      await this.#save(cleared);
      this.#tokenVault.invalidateAll();
      return this.#buildStatus(cleared);
    });
  }

  /**
   * Pauses any active 24/7 cloud briefings left running on the previous shared
   * vault after the owner switched to a new vault and chose "Keep on old vault".
   */
  public pausePreviousVaultBriefings(): Promise<{
    readonly pausedCount: number;
    readonly status: CloudSyncStatusViewV1;
  }> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const previousOwnerId = saved.previousSharedOwnerId;
      if (!previousOwnerId || !this.#options.channel) {
        return { pausedCount: 0, status: await this.#buildStatus(saved) };
      }
      const licence =
        (await this.#options.getPaidLicence().catch(() => undefined)) ??
        (await this.#options.getDeletionLicence?.().catch(() => undefined));
      if (!licence) {
        throw new Error(
          "No subscription licence was found on this computer to pause briefings on your previous vault.",
        );
      }
      const auth = {
        deviceName: this.#deviceName,
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        licenceToken: licence.token,
        ownerId: previousOwnerId,
        platform: this.#platform,
        serviceUrl: this.#options.channel.serviceUrl,
      };
      const listed = await listCloudBriefings(auth);
      let pausedCount = 0;
      for (const briefing of listed.briefings) {
        if (!briefing.enabled) continue;
        await saveCloudBriefing(auth, {
          ...(briefing.dayOfWeek !== undefined
            ? { dayOfWeek: briefing.dayOfWeek }
            : {}),
          enabled: false,
          hourUtc: briefing.hourUtc,
          id: briefing.id,
          includeConnectorIds: briefing.includeConnectorIds,
          includeWeather: briefing.includeWeather,
          ...(briefing.localHour !== undefined
            ? { localHour: briefing.localHour }
            : {}),
          ...(briefing.localMinute !== undefined
            ? { localMinute: briefing.localMinute }
            : {}),
          minuteUtc: briefing.minuteUtc,
          ...(briefing.promptTemplate !== undefined
            ? { promptTemplate: briefing.promptTemplate }
            : {}),
          scheduleKind: briefing.scheduleKind,
          ...(briefing.timezone !== undefined
            ? { timezone: briefing.timezone }
            : {}),
          title: briefing.title,
          ...(briefing.weatherLocation !== undefined
            ? { weatherLocation: briefing.weatherLocation }
            : {}),
        });
        pausedCount += 1;
      }
      const nextSummary: CloudSyncLeftBehindVaultSummaryV1 | undefined =
        saved.leftBehindVaultSummary
          ? {
              briefingCount: 0,
              connectorCount: saved.leftBehindVaultSummary.connectorCount,
            }
          : undefined;
      const next: CloudSyncSavedV1 = {
        ...saved,
        ...(nextSummary ? { leftBehindVaultSummary: nextSummary } : {}),
      };
      await this.#save(next);
      return {
        pausedCount,
        status: await this.#buildStatus(next),
      };
    });
  }

  /**
   * Deletes this member's encrypted records, backups, connectors, briefings,
   * and device registrations on the sync server. Passes `?namespaceId=<ns>`
   * alongside `X-Teyrin-Owner-Id` so Team members only wipe their own data
   * (Finding 2 & Finding 3). Works even when Cloud Sync is turned off on this
   * computer OR after a paid plan has ended (Finding #7).
   */
  public deleteAllCloudData(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const existing = await this.#load();
      const channel = this.#requireChannel();
      const licence =
        (await this.#options.getDeletionLicence?.()) ??
        (await this.#options.getPaidLicence());
      if (!licence) {
        throw new Error(
          "No subscription licence was found on this computer to authenticate cloud deletion.",
        );
      }
      const ownerId = this.#resolveExistingOwnerId(existing);
      const namespaceId = this.#resolveExistingNamespaceId(existing);
      const deleteUrl = namespaceId
        ? `${channel.serviceUrl}/v1/sync/data?namespaceId=${encodeURIComponent(namespaceId)}`
        : `${channel.serviceUrl}/v1/sync/data`;
      const fetcher = this.#options.fetcher ?? fetch;
      const res = await fetcher(deleteUrl, {
        headers: {
          Authorization: `Bearer ${licence.token}`,
          "Content-Type": "application/json",
          "X-Teyrin-Device-Name": this.#deviceName,
          ...(ownerId ? { "X-Teyrin-Owner-Id": ownerId } : {}),
          "X-Teyrin-Platform": this.#platform,
        },
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`Synced data deletion failed (${res.status}).`);
      }
      const cleared: CloudSyncSavedV1 = {
        ...this.#emptySaved(),
        ...(ownerId ? { activeOwnerId: ownerId } : {}),
        manuallyDisabled: true,
        ...(existing.ownerSecret ? { ownerSecret: existing.ownerSecret } : {}),
        ...planChoices({ ...existing, syncProviderKeys: false }),
      };
      await this.#save(cleared);
      this.#tokenVault.invalidateAll();
      return this.#buildStatus(cleared);
    });
  }

  async #syncUnlocked(saved: CloudSyncSavedV1): Promise<CloudSyncRunResultV1> {
    this.#syncing = true;
    try {
      let pullOtherDevicesPresent = false;
      const { client, paid } = await this.#makeClient(saved, (meta) => {
        if (meta.otherDevicesPresent) {
          pullOtherDevicesPresent = true;
        }
      });
      const projectIdMap = this.#seedProjectIdMap(saved.projectIdMap);
      const syncedProjects: Record<string, CloudSyncSyncedProjectMetadataV1> = {
        ...(saved.syncedProjects ?? {}),
      };
      const conversationTaint: Record<string, CloudSyncConversationTaintV1> = {
        ...(saved.conversationTaint ?? {}),
      };
      const pushedDigests = { ...saved.pushedDigests };
      const recordRevisions = { ...saved.recordRevisions };
      const applyRemoteDeletions = saved.syncDeletions !== false;
      const syncProviderKeys = saved.syncProviderKeys === true;
      const knownSyncedProviderKeys: Record<string, string> = {
        ...(saved.knownSyncedProviderKeys ?? {}),
      };

      const sharesConnections = saved.connectionSharing?.all === true;
      let carried: CarriedConnectionsStateV1 = saved.carried ?? NOTHING_CARRIED;

      // 1. Pull remote encrypted updates since our last pull cursor. The first
      // time connected apps are included, that is from the beginning, because
      // an earlier version may have passed over them.
      const pullRes = await client.pull(
        sharesConnections && !carried.started ? 0 : saved.cursor,
      );
      const heard = sharesConnections
        ? this.#hearConnections(
            pullRes.records,
            carried,
            recordRevisions,
            vaultMemberRecordId(paid.deviceId),
          )
        : { carried: { ...carried, started: false }, changed: false };
      carried = heard.carried;

      // Finding 1 & Finding 2: Detect whether another device has joined or
      // contributed to this vault (via E2EE `vault_manifest:member:*` markers,
      // content records not pushed by this computer, or server
      // `otherDevicesPresent` / `vaultDeviceCount > 1`). A single computer
      // syncing alone keeps `ownerScopeShared: false`.
      const sawRecordFromOtherDevice =
        pullOtherDevicesPresent ||
        this.#recordsIndicateOtherDevice(pullRes.records, saved, paid.deviceId);

      const applied = await this.#applyRecords(
        pullRes.records,
        projectIdMap,
        syncedProjects,
        {
          applyRemoteDeletions,
          ...(saved.conversationPlaces
            ? { conversationPlaces: saved.conversationPlaces }
            : {}),
          ...(saved.conversationPlacesWaiting
            ? { conversationPlacesWaiting: saved.conversationPlacesWaiting }
            : {}),
          conversationTaint,
          knownRecordRevisions: recordRevisions,
          knownSyncedProviderKeys,
          mode: "sync",
          ...(saved.projectPlaces
            ? { projectPlaces: saved.projectPlaces }
            : {}),
          ...(saved.projectPlacesWaiting
            ? { projectPlacesWaiting: saved.projectPlacesWaiting }
            : {}),
          syncProviderKeys,
        },
      );

      // Record digests of pulled records that now match local state so we never
      // bounce unchanged data back. Skip records where local won a clash so the
      // winning local branch is still pushed if not yet uploaded.
      for (const rec of pullRes.records) {
        if (
          rec.kind === "provider_key_vault" &&
          !(isConnectionRecord(rec) ? sharesConnections : syncProviderKeys)
        ) {
          continue;
        }
        const key = `${rec.kind}:${rec.id}`;
        recordRevisions[key] = Math.max(
          recordRevisions[key] ?? 0,
          rec.revision,
        );
        if (!applied.keptLocalKeys.has(key)) {
          pushedDigests[key] = digestSyncRecord(rec);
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
      const {
        conversationPlaces,
        projectPlaces,
        records: localRecords,
      } = await this.#collectAllLocalRecords(recordRevisions, {
        conversationPlacesWaiting: applied.conversationPlacesWaiting,
        conversationTaint,
        includeDeletions: applyRemoteDeletions,
        includeProviderKeys: syncProviderKeys,
        knownSyncedProviderKeys,
        projectIdMap,
        projectPlacesWaiting: applied.projectPlacesWaiting,
      });
      const { records: own, sent } = await this.#ownConnectionRecords(
        saved,
        carried,
        recordRevisions,
        vaultMemberRecordId(paid.deviceId),
      );
      carried = { ...carried, sent };

      // Align canonical Desktop project & alias-translated conversation digests
      // for inbound `kind: "project"` records (such as mobile `proj_<24 hex>`
      // records) so Desktop never echo-pushes duplicate project or linked
      // conversation envelopes back to the server.
      if (applied.pulledProjects.length > 0) {
        const localProjectsByKey = new Map<
          string,
          CloudSyncModule.SyncPlaintextRecordV1
        >();
        for (const rec of localRecords) {
          if (rec.kind === "project") {
            localProjectsByKey.set(rec.id, rec);
          }
        }
        for (const pulledProject of applied.pulledProjects) {
          if (pulledProject.deleted || !pulledProject.canonicalKey) continue;
          const matchingLocal = localProjectsByKey.get(
            pulledProject.canonicalKey,
          );
          if (!matchingLocal) continue;
          const localName =
            typeof matchingLocal.payload["name"] === "string"
              ? matchingLocal.payload["name"].trim().toLowerCase()
              : "";
          const localInstructions =
            typeof matchingLocal.payload["instructions"] === "string"
              ? matchingLocal.payload["instructions"]
              : "";
          const localArchived = matchingLocal.payload["archived"] === true;
          // A phone does not say where a project sits or what it was called
          // before, so its record cannot stand in for this computer's own. Nor
          // can that of a computer it has not been moved on yet.
          const here = matchingLocal.payload["parentProjectId"];
          const parentHere =
            typeof here === "string" ? (projectIdMap[here] ?? here) : null;
          const parentThere = pulledProject.parentId
            ? (projectIdMap[pulledProject.parentId] ?? pulledProject.parentId)
            : null;
          if (
            parentHere !== parentThere ||
            (matchingLocal.payload["formerIds"] &&
              !pulledProject.saysFormerNames)
          ) {
            continue;
          }
          if (
            localName === pulledProject.name.trim().toLowerCase() &&
            localInstructions === pulledProject.instructions &&
            localArchived === pulledProject.archived
          ) {
            pushedDigests[`project:${pulledProject.canonicalKey}`] =
              digestSyncRecord(matchingLocal);
          }
        }
      }

      if (pullRes.records.length > 0) {
        const localConversationsById = new Map<
          string,
          CloudSyncModule.SyncPlaintextRecordV1
        >();
        for (const rec of localRecords) {
          if (rec.kind === "conversation_delta" && rec.deleted !== true) {
            localConversationsById.set(rec.id, rec);
          }
        }
        for (const rec of pullRes.records) {
          if (
            rec.kind !== "conversation_delta" ||
            rec.deleted === true ||
            rec.payload["deleted"] === true
          ) {
            continue;
          }
          const key = `conversation_delta:${rec.id}`;
          if (applied.keptLocalKeys.has(key)) continue;
          const matchingLocal = localConversationsById.get(rec.id);
          if (!matchingLocal) continue;
          const remoteProjectId =
            typeof rec.payload["projectId"] === "string"
              ? rec.payload["projectId"]
              : null;
          const localSyncProjectId =
            typeof matchingLocal.payload["projectId"] === "string"
              ? matchingLocal.payload["projectId"]
              : null;
          if (
            remoteProjectId &&
            localSyncProjectId &&
            remoteProjectId !== localSyncProjectId &&
            projectIdMap[remoteProjectId] &&
            projectIdMap[remoteProjectId] === projectIdMap[localSyncProjectId]
          ) {
            const normalizedRemote = {
              ...rec.payload,
              projectId: localSyncProjectId,
            };
            if (
              digestSyncRecord({ ...rec, payload: normalizedRemote }) ===
              digestSyncRecord(matchingLocal)
            ) {
              pushedDigests[key] = digestSyncRecord(matchingLocal);
            }
          }
        }
      }
      const toPush: CloudSyncModule.SyncPlaintextRecordV1[] = [];
      const pendingDigests = new Map<
        string,
        { readonly digest: string; readonly revision: number }
      >();

      for (const rec of [...localRecords, ...own]) {
        const key = `${rec.kind}:${rec.id}`;
        const digest = digestSyncRecord(rec);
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
          { conversationTaint, includeDeletions: false },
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
      const activeOwnerId = this.#resolveExistingOwnerId(saved);
      const lastNamespaceId = this.#resolveExistingNamespaceId(saved);
      const nextSaved: CloudSyncSavedV1 = {
        ...(activeOwnerId ? { activeOwnerId } : {}),
        conversationPlaces,
        conversationPlacesWaiting: applied.conversationPlacesWaiting,
        ...(Object.keys(conversationTaint).length > 0
          ? { conversationTaint }
          : {}),
        cursor: nextCursor,
        enabled: true,
        knownSyncedProviderKeys,
        ...(lastAutoBackupAt ? { lastAutoBackupAt } : {}),
        ...(lastBackupAttemptAt ? { lastBackupAttemptAt } : {}),
        ...(lastBackupError ? { lastBackupError } : {}),
        ...(lastBackupStatus ? { lastBackupStatus } : {}),
        ...(lastNamespaceId ? { lastNamespaceId } : {}),
        lastSyncedAt: nowIso,
        ...(saved.leftBehindVaultSummary
          ? { leftBehindVaultSummary: saved.leftBehindVaultSummary }
          : {}),
        ...(oldestRestorePointAt ? { oldestRestorePointAt } : {}),
        ownerScopeShared:
          saved.ownerScopeShared === true || sawRecordFromOtherDevice,
        ...(saved.ownerScopeShared !== true &&
        !sawRecordFromOtherDevice &&
        saved.ownerScopeSharedUnverified
          ? { ownerScopeSharedUnverified: false }
          : {}),
        ...(saved.ownerSecret ? { ownerSecret: saved.ownerSecret } : {}),
        phoneWakeAlerts: saved.phoneWakeAlerts !== false,
        ...(saved.previousSharedOwnerId
          ? { previousSharedOwnerId: saved.previousSharedOwnerId }
          : {}),
        projectIdMap,
        projectPlaces,
        projectPlacesWaiting: applied.projectPlacesWaiting,
        ...(saved.promotedConnectors
          ? { promotedConnectors: saved.promotedConnectors }
          : {}),
        ...(saved.connectionSharing
          ? { connectionSharing: saved.connectionSharing }
          : {}),
        ...planChoices(saved),
        carried,
        pushedDigests,
        recordRevisions,
        ...(saved.recoveryKey ? { recoveryKey: saved.recoveryKey } : {}),
        ...(saved.recoveryKeyBackupPending === true
          ? { recoveryKeyBackupPending: true }
          : {}),
        schemaVersion: 1,
        ...(skippedItems.length > 0 ? { skippedItems } : {}),
        syncDeletions: applyRemoteDeletions,
        syncedProjects,
        syncProviderKeys,
      };
      await this.#save(nextSaved);

      if (applied.dataChanged) {
        this.#options.dataBridge.onDataChanged?.();
      }
      if (applied.providerKeys > 0) {
        this.#options.dataBridge.onProviderKeysChanged?.();
      }
      if (heard.changed) this.#options.dataBridge.onConnectionsChanged?.();

      const status = await this.#buildStatus(nextSaved);
      return {
        conflicts: applied.conflicts,
        pulled:
          applied.conversations +
          applied.deletedConversations +
          applied.memories +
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

  /** Notes what the other computers have connected or disconnected. */
  #hearConnections(
    records: readonly CloudSyncModule.SyncPlaintextRecordV1[],
    before: CarriedConnectionsStateV1,
    knownRevisions: Readonly<Record<string, number>>,
    thisComputer: string,
  ): {
    readonly carried: CarriedConnectionsStateV1;
    readonly changed: boolean;
  } {
    const incoming = { ...before.incoming };
    const sent = { ...before.sent };
    const latest = new Map<string, number>();
    let changed = false;
    for (const rec of records) {
      if (!isConnectionRecord(rec)) continue;
      // What this computer sent comes back with the revision it already knows.
      // The first time, an earlier version may have seen them and moved on.
      const seen = before.started
        ? knownRevisions[`${rec.kind}:${rec.id}`]
        : undefined;
      const known = latest.get(rec.id) ?? seen ?? 0;
      if (rec.revision <= known) continue;
      latest.set(rec.id, rec.revision);
      const connectorId = rec.id.slice("connection_".length);
      if (rec.deleted === true) {
        delete incoming[connectorId];
        delete sent[connectorId];
        changed = true;
        continue;
      }
      let connection: CloudSyncModule.SyncedConnectionV1;
      try {
        connection = this.#cloudSync.readSyncedConnection(rec.id, rec.payload);
      } catch {
        // From a newer Teyrin, or damaged. Everything else still syncs.
        continue;
      }
      if (connection.from === thisComputer) {
        // Its own, read back after sync was set up again.
        delete incoming[connectorId];
        sent[connectorId] ??= connectorId;
      } else {
        // Another computer speaks for it now, so this one no longer does.
        incoming[connectorId] = connection;
        delete sent[connectorId];
      }
      changed = true;
    }
    return {
      carried: { ...before, incoming, sent, started: true },
      changed,
    };
  }

  /** This computer's connected apps, and any it has to say are gone. */
  async #ownConnectionRecords(
    saved: CloudSyncSavedV1,
    carried: CarriedConnectionsStateV1,
    revisions: Readonly<Record<string, number>>,
    from: string,
  ): Promise<{
    readonly records: readonly CloudSyncModule.SyncPlaintextRecordV1[];
    readonly sent: Readonly<Record<string, string>>;
  }> {
    const choice = saved.connectionSharing ?? NOT_SHARING;
    const own = choice.all
      ? await this.#options.dataBridge
          .exportConnections?.(
            carried,
            choice,
            Object.values(saved.promotedConnectors ?? {}),
          )
          .catch(() => undefined)
      : { connections: [], unreadable: [] };
    // Not knowing is not the same as having none.
    if (!own) return { records: [], sent: carried.sent };
    const updatedAt = new Date(this.#now()).toISOString();
    const record = (
      connectorId: string,
      payload: Readonly<Record<string, unknown>>,
      deleted: boolean,
    ): CloudSyncModule.SyncPlaintextRecordV1 => {
      const id = `connection_${connectorId}`;
      return {
        ...(deleted ? { deleted: true } : {}),
        id,
        kind: "provider_key_vault",
        payload: {
          ...payload,
          connectorId,
          ...(deleted ? { deleted: true } : {}),
          schemaVersion: 1,
        },
        revision: Math.max(1, revisions[`provider_key_vault:${id}`] ?? 1),
        updatedAt,
      };
    };
    const mine = own.connections.filter(
      ({ connection }) => !carried.incoming[connection.connectorId],
    );
    const sent: Record<string, string> = {};
    for (const connectorId of own.unreadable) {
      const localId = carried.sent[connectorId];
      if (localId) sent[connectorId] = localId;
    }
    for (const { connection, localId } of mine) {
      sent[connection.connectorId] = localId;
    }
    return {
      records: [
        ...mine.map(({ connection }) =>
          record(connection.connectorId, { ...connection, from }, false),
        ),
        ...Object.keys(carried.sent)
          .filter((connectorId) => !sent[connectorId])
          .map((connectorId) => record(connectorId, {}, true)),
      ],
      sent,
    };
  }

  public readCarriedConnections(): Promise<CarriedConnectionsStateV1> {
    return this.#inTurn(
      async () => (await this.#load()).carried ?? NOTHING_CARRIED,
    );
  }

  public updateCarriedConnections(
    change: (state: CarriedConnectionsStateV1) => CarriedConnectionsStateV1,
  ): Promise<void> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      await this.#save({
        ...saved,
        carried: change(saved.carried ?? NOTHING_CARRIED),
      });
    });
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

  /**
   * A name is all that ties projects together across computers, so a rename on
   * one device would leave the old project behind on the others and add a
   * second. This finds the project here that a differently named one stands for.
   */
  #sameProjectUnderAnotherName(
    rec: CloudSyncModule.SyncPlaintextRecordV1,
    name: string,
    payloadProjectId: string,
    projectIdMap: Readonly<Record<string, string>>,
    previous: CloudSyncSyncedProjectMetadataV1 | undefined,
  ): Pick<CloudSyncProjectRecordV1, "localProjectId" | "renamed"> {
    const keys = new Map(
      this.#options.dataBridge
        .exportProjects()
        .map((item) => [item.id, canonicalSyncProjectKey(item.name)]),
    );
    const newKey = canonicalSyncProjectKey(name);
    if ([...keys.values()].includes(newKey)) return {};
    const formerKeys = [
      ...(Array.isArray(rec.payload["formerIds"])
        ? rec.payload["formerIds"]
        : []),
      payloadProjectId,
      ...(previous?.name ? [canonicalSyncProjectKey(previous.name)] : []),
    ];
    for (const key of formerKeys) {
      if (typeof key !== "string" || key === newKey) continue;
      const localProjectId = projectIdMap[key];
      // Still under its old name here, so the new one is news.
      if (localProjectId && keys.get(localProjectId) === key) {
        return { localProjectId, renamed: true };
      }
    }
    // A phone keeps sending the name it knows after a rename on this computer.
    const known = previous?.localProjectId ?? projectIdMap[payloadProjectId];
    return rec.id.startsWith("proj_") && known && keys.has(known)
      ? { localProjectId: known }
      : {};
  }

  async #applyRecords(
    records: readonly CloudSyncModule.SyncPlaintextRecordV1[],
    projectIdMap: Record<string, string>,
    syncedProjects: Record<string, CloudSyncSyncedProjectMetadataV1>,
    options: CloudSyncApplyConversationOptionsV1 & {
      readonly conversationPlaces?: Readonly<Record<string, string>>;
      readonly conversationPlacesWaiting?: Readonly<
        Record<string, string | null>
      >;
      readonly conversationTaint?: Record<string, CloudSyncConversationTaintV1>;
      readonly knownRecordRevisions?: Readonly<Record<string, number>>;
      readonly knownSyncedProviderKeys?: Readonly<Record<string, string>>;
      readonly projectPlaces?: Readonly<Record<string, ProjectPlaceV1>>;
      readonly projectPlacesWaiting?: Readonly<Record<string, ProjectPlaceV1>>;
      readonly syncProviderKeys?: boolean;
    },
  ): Promise<{
    readonly conflicts: number;
    readonly conversationPlacesWaiting: Readonly<Record<string, string | null>>;
    readonly conversations: number;
    readonly dataChanged: boolean;
    readonly deletedConversations: number;
    readonly keptLocalKeys: ReadonlySet<string>;
    readonly memories: number;
    readonly projectPlacesWaiting: Readonly<Record<string, ProjectPlaceV1>>;
    readonly projects: number;
    readonly providerKeys: number;
    readonly pulledProjects: readonly CloudSyncPulledProjectV1[];
    readonly skills: number;
  }> {
    let projectsApplied = 0;
    let conversationsApplied = 0;
    let deletedConversations = 0;
    let memoriesApplied = 0;
    let skillsApplied = 0;
    let providerKeysApplied = 0;
    let conflicts = 0;
    let dataChanged = false;
    const keptLocalKeys = new Set<string>();
    const pulledProjects: CloudSyncPulledProjectV1[] = [];
    const projectsBefore = new Set(
      this.#options.dataBridge.exportProjects().map((project) => project.id),
    );
    /** By project here, so the last word on each is the one that counts. */
    const places = new Map<
      string,
      Omit<IncomingProjectPlaceV1, "localProjectId">
    >();
    for (const [id, place] of Object.entries(
      options.projectPlacesWaiting ?? {},
    )) {
      places.set(id, { ...place, deliberate: true });
    }

    // `kind: "vault_manifest"` records (including `member:<deviceId>` markers)
    // are vault-membership metadata only and are intentionally ignored here.
    const contentRecords = records.filter(
      (rec) => rec.kind !== "vault_manifest",
    );

    // 1. Projects first so synced conversations resolve into the right local project.
    // Cleanly handles both Desktop (`syncproj_<16 hex>`) and Mobile (`proj_<24 hex>`,
    // `{ projectId, name, instructions, conversationIds, updatedAt }`, `deleted?: true`)
    // encrypted records without throwing, corrupting sync state, or echo-pushing.
    for (const rec of contentRecords) {
      if (rec.kind !== "project") continue;
      try {
        const p =
          rec.payload &&
          typeof rec.payload === "object" &&
          !Array.isArray(rec.payload)
            ? rec.payload
            : {};
        const isDeleted = rec.deleted === true || p["deleted"] === true;
        const name =
          typeof p["name"] === "string" ? p["name"].trim().slice(0, 120) : "";
        const payloadProjectId =
          typeof p["projectId"] === "string" && p["projectId"].trim()
            ? p["projectId"].trim().slice(0, 160)
            : rec.id;
        const updatedAt =
          typeof p["updatedAt"] === "string" && p["updatedAt"].trim()
            ? p["updatedAt"].trim()
            : rec.updatedAt;
        const conversationIds = parseSyncedProjectConversationIds(
          p["conversationIds"],
        );

        if (isDeleted) {
          const prev = syncedProjects[rec.id];
          syncedProjects[rec.id] = {
            conversationIds: [],
            deleted: true,
            instructions: "",
            ...(prev?.localProjectId
              ? { localProjectId: prev.localProjectId }
              : {}),
            name: name || prev?.name || "",
            projectId: payloadProjectId || prev?.projectId || rec.id,
            recordId: rec.id,
            updatedAt,
          };
          pulledProjects.push({
            archived: false,
            ...(name ? { canonicalKey: canonicalSyncProjectKey(name) } : {}),
            deleted: true,
            instructions: "",
            name: name || prev?.name || "",
            recordId: rec.id,
          });
          continue;
        }

        // What this computer sent under a project's former name comes back to it
        // too, and must not bring that name back as a second project.
        const localId = projectIdMap[rec.id];
        if (
          options.mode === "sync" &&
          rec.id.startsWith("syncproj_") &&
          rec.revision <=
            (options.knownRecordRevisions?.[`project:${rec.id}`] ?? 0) &&
          this.#options.dataBridge
            .exportProjects()
            .some(
              (item) =>
                item.id === localId &&
                canonicalSyncProjectKey(item.name) !== rec.id,
            )
        ) {
          continue;
        }

        const instructions =
          typeof p["instructions"] === "string" ? p["instructions"] : "";
        const archived = p["archived"] === true;
        if (!name) {
          // Record minimal metadata if projectId is present without crashing.
          if (typeof p["projectId"] === "string" && p["projectId"].trim()) {
            syncedProjects[rec.id] = {
              ...(archived ? { archived: true } : {}),
              conversationIds,
              instructions,
              name: "",
              projectId: payloadProjectId,
              recordId: rec.id,
              updatedAt,
            };
          }
          continue;
        }

        const hasPreferredModelId = typeof p["preferredModelId"] === "string";
        const hasPreferredRouteId = typeof p["preferredRouteId"] === "string";
        const projectRecord: CloudSyncProjectRecordV1 = {
          archived,
          ...(conversationIds.length > 0 ? { conversationIds } : {}),
          id: rec.id,
          instructions,
          name,
          ...(hasPreferredModelId
            ? { preferredModelId: p["preferredModelId"] as string }
            : {}),
          ...(hasPreferredRouteId
            ? { preferredRouteId: p["preferredRouteId"] as string }
            : {}),
          ...(!hasPreferredModelId && !hasPreferredRouteId
            ? { preserveUnspecifiedPreferences: true }
            : {}),
          ...(payloadProjectId !== rec.id
            ? { projectId: payloadProjectId }
            : {}),
          ...this.#sameProjectUnderAnotherName(
            rec,
            name,
            payloadProjectId,
            projectIdMap,
            syncedProjects[rec.id],
          ),
          updatedAt,
        };
        const result = this.#options.dataBridge.applyProject(projectRecord);
        const canonicalKey = canonicalSyncProjectKey(name);
        projectIdMap[rec.id] = result.localProjectId;
        projectIdMap[payloadProjectId] = result.localProjectId;
        projectIdMap[canonicalKey] = result.localProjectId;
        syncedProjects[rec.id] = {
          ...(archived ? { archived: true } : {}),
          conversationIds,
          instructions,
          localProjectId: result.localProjectId,
          name,
          projectId: payloadProjectId,
          recordId: rec.id,
          updatedAt,
        };
        const parentId =
          typeof p["parentProjectId"] === "string" &&
          p["parentProjectId"].trim()
            ? p["parentProjectId"].trim()
            : null;
        pulledProjects.push({
          archived,
          canonicalKey,
          deleted: false,
          instructions,
          name,
          recordId: rec.id,
          saysFormerNames: Array.isArray(p["formerIds"]),
          ...("parentProjectId" in p ? { parentId } : {}),
        });
        // A phone lists projects but does not arrange them.
        if ("parentProjectId" in p) {
          places.set(result.localProjectId, {
            // A backup brings back what is missing and leaves the rest in use.
            ...(options.mode === "sync" ||
            !projectsBefore.has(result.localProjectId)
              ? { archived }
              : {}),
            deliberate: options.mode === "sync" && p["followsPlaces"] === true,
            parentId,
          });
        }
        if (result.changed) {
          projectsApplied += 1;
          dataChanged = true;
        }
      } catch {
        // Isolate per-record failures so one bad record never blocks sync.
      }
    }

    // A project can arrive before the one it sits inside, so places come last.
    let projectPlacesWaiting: Readonly<Record<string, ProjectPlaceV1>> = {};
    if (places.size > 0) {
      const known = new Set(
        this.#options.dataBridge.exportProjects().map((project) => project.id),
      );
      const parentHere = (id: string) => {
        const localId = projectIdMap[id];
        return localId && known.has(localId) ? localId : id;
      };
      const arranged = this.#options.dataBridge.arrangeProjects?.(
        [...places].map(([localProjectId, place]) => ({
          ...place,
          localProjectId,
          ...(place.parentId ? { parentId: parentHere(place.parentId) } : {}),
        })),
        options.projectPlaces ?? {},
      );
      if (arranged?.changed) dataChanged = true;
      projectPlacesWaiting = arranged?.waiting ?? {};
    }

    // 2. Conversations & deletion tombstones (per-record try/catch for Finding #2).
    const conversationPlacesWaiting: Record<string, string | null> = {};
    const chatProjects = new Map(
      this.#options.dataBridge.conversationProjects?.(),
    );
    const projectsHere = new Set(
      this.#options.dataBridge.exportProjects().map((project) => project.id),
    );
    /** Moves a chat another device moved, and says which project it is in. */
    const placeConversation = (
      id: string,
      there: string | null,
      deliberate: boolean,
    ): string | null => {
      const here = chatProjects.get(id);
      if (here === undefined || here === there) return there;
      const agreed = options.conversationPlaces;
      if (
        !deliberate ||
        options.mode !== "sync" ||
        (agreed && there === (agreed[id] ?? null)) ||
        (there !== null && !projectsHere.has(there))
      ) {
        return here;
      }
      try {
        this.#options.dataBridge.moveConversation?.(id, there);
      } catch {
        conversationPlacesWaiting[id] = there;
        return here;
      }
      delete conversationPlacesWaiting[id];
      chatProjects.set(id, there);
      dataChanged = true;
      return there;
    };
    for (const [id, there] of Object.entries(
      options.conversationPlacesWaiting ?? {},
    )) {
      placeConversation(id, there, true);
    }
    for (const rec of records) {
      if (rec.kind !== "conversation_delta") continue;
      try {
        const p = rec.payload;
        const remoteProjectId =
          typeof p["projectId"] === "string" ? p["projectId"] : null;
        const mappedProjectId = placeConversation(
          rec.id,
          remoteProjectId && projectIdMap[remoteProjectId]
            ? projectIdMap[remoteProjectId]
            : remoteProjectId,
          p["followsPlaces"] === true && p["deleted"] !== true,
        );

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
            const rawCitations = Array.isArray(entry["citations"])
              ? entry["citations"]
              : [];
            const citations: {
              readonly claim?: string;
              readonly id: string;
              readonly locator: string;
              readonly title: string;
            }[] = [];
            for (const c of rawCitations.slice(0, 20)) {
              if (!c || typeof c !== "object") continue;
              const recC = c as Record<string, unknown>;
              const cid =
                typeof recC["id"] === "string" ? recC["id"].trim() : "";
              const locator =
                typeof recC["locator"] === "string"
                  ? recC["locator"].trim()
                  : "";
              const title =
                typeof recC["title"] === "string" && recC["title"].trim()
                  ? recC["title"].trim()
                  : cid;
              const claim =
                typeof recC["claim"] === "string" && recC["claim"].trim()
                  ? recC["claim"].trim().slice(0, 240)
                  : undefined;
              if (cid && locator) {
                citations.push({
                  ...(claim ? { claim } : {}),
                  id: cid,
                  locator,
                  title,
                });
              }
            }
            messages.push({
              ...(citations.length > 0 ? { citations } : {}),
              content:
                entry["role"] === "assistant"
                  ? drawnAnswerV1(entry["content"], entry["richContent"])
                  : entry["content"],
              role: entry["role"],
              ...(sensitivity ? { sensitivity } : {}),
              ...(sourceTrust ? { sourceTrust } : {}),
            });
          }
        }
        if (messages.length === 0) continue;

        // Finding 5: Monotonically preserve private connector / external taint
        // across devices — NEVER allow a sync pull to clear taint flags.
        const inferredTaint = inferConversationTaintFromMessages(messages);
        const prevTaint = options.conversationTaint?.[rec.id];
        const hasPrivateConnectorData = Boolean(
          prevTaint?.hasPrivateConnectorData ||
          p["hasPrivateConnectorData"] === true ||
          inferredTaint.hasPrivateConnectorData,
        );
        const hasUntrustedExternalContent = Boolean(
          hasPrivateConnectorData ||
          prevTaint?.hasUntrustedExternalContent ||
          p["hasUntrustedExternalContent"] === true ||
          inferredTaint.hasUntrustedExternalContent,
        );
        if (
          options.conversationTaint &&
          (hasPrivateConnectorData || hasUntrustedExternalContent)
        ) {
          options.conversationTaint[rec.id] = {
            ...(hasPrivateConnectorData
              ? { hasPrivateConnectorData: true }
              : {}),
            ...(hasUntrustedExternalContent
              ? { hasUntrustedExternalContent: true }
              : {}),
          };
        }

        const convResult = this.#options.dataBridge.applyConversation(
          {
            archived: p["archived"] === true,
            ...(hasPrivateConnectorData
              ? { hasPrivateConnectorData: true }
              : {}),
            ...(hasUntrustedExternalContent
              ? { hasUntrustedExternalContent: true }
              : {}),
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

    // 3b. Personal memories (`kind: "memory"`), idempotent LWW per canonical slot.
    if (this.#options.dataBridge.applyMemory) {
      for (const rec of records) {
        if (rec.kind !== "memory") continue;
        try {
          const p = rec.payload;
          const slot = typeof p["slot"] === "string" ? p["slot"].trim() : "";
          if (!slot) continue;
          const isDeleted = rec.deleted === true || p["deleted"] === true;
          const text = isDeleted
            ? ""
            : typeof p["text"] === "string"
              ? p["text"]
              : "";
          const updatedAt =
            typeof p["updatedAt"] === "string" && p["updatedAt"].trim()
              ? p["updatedAt"]
              : rec.updatedAt;
          const rawCategory =
            typeof p["category"] === "string" ? p["category"] : "general";
          const lastDay = syncedLastDay(p["expiresAt"]);
          const result = this.#options.dataBridge.applyMemory(
            {
              category: toPortableSyncMemoryCategory(rawCategory, slot),
              ...(isDeleted ? { deleted: true } : {}),
              ...(lastDay ? { expiresAt: lastDay } : {}),
              id: rec.id,
              slot,
              text,
              updatedAt,
            },
            {
              ...(options.applyRemoteDeletions !== undefined
                ? { applyRemoteDeletions: options.applyRemoteDeletions }
                : {}),
              ...(options.mode !== undefined ? { mode: options.mode } : {}),
            },
          );
          if (result.keptLocal === true) {
            keptLocalKeys.add(`${rec.kind}:${rec.id}`);
          }
          if (result.changed) {
            memoriesApplied += 1;
            dataChanged = true;
          }
        } catch {
          // Isolate per-memory failures so one bad record never stops sync.
        }
      }
    }

    // 3c. Region & Units preferences (`kind: "favourite_models"`, `id: "prefs_regional_v1"`).
    if (this.#options.dataBridge.applyRegionalPreferences) {
      for (const rec of records) {
        if (
          rec.kind !== "favourite_models" ||
          rec.id !== REGIONAL_PREFS_SYNC_RECORD_ID ||
          rec.deleted === true
        ) {
          continue;
        }
        try {
          const normalized = normalizeSyncedRegionalPrefs(
            rec.payload,
            rec.updatedAt,
          );
          if (!normalized || !normalized.updatedAt) continue;
          const result =
            this.#options.dataBridge.applyRegionalPreferences(normalized);
          if (result.keptLocal === true) {
            keptLocalKeys.add(`${rec.kind}:${rec.id}`);
          }
          if (result.changed) {
            dataChanged = true;
          }
        } catch {
          // Isolate malformed regional preference records.
        }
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
      conversationPlacesWaiting,
      conversations: conversationsApplied,
      dataChanged,
      deletedConversations,
      keptLocalKeys,
      memories: memoriesApplied,
      projectPlacesWaiting,
      projects: projectsApplied,
      providerKeys: providerKeysApplied,
      pulledProjects,
      skills: skillsApplied,
    };
  }

  async #collectAllLocalRecords(
    revisions: Readonly<Record<string, number>>,
    options?: {
      readonly conversationPlacesWaiting?: Readonly<
        Record<string, string | null>
      >;
      readonly conversationTaint?: Record<string, CloudSyncConversationTaintV1>;
      readonly includeDeletions?: boolean;
      readonly includeProviderKeys?: boolean;
      readonly knownSyncedProviderKeys?: Readonly<Record<string, string>>;
      readonly projectIdMap?: Readonly<Record<string, string>>;
      readonly projectPlacesWaiting?: Readonly<Record<string, ProjectPlaceV1>>;
    },
  ): Promise<{
    readonly conversationPlaces: Record<string, string>;
    readonly projectPlaces: Record<string, ProjectPlaceV1>;
    readonly records: readonly CloudSyncModule.SyncPlaintextRecordV1[];
    readonly skippedLocalOnly: readonly {
      readonly id: string;
      readonly title: string;
    }[];
  }> {
    const out: CloudSyncModule.SyncPlaintextRecordV1[] = [];
    const projects = this.#options.dataBridge.exportProjects();
    const projectIds = projects.map((p) => p.id);
    const localToSyncProjectId = new Map<string, string>(
      projects.map((p) => [p.id, canonicalSyncProjectKey(p.name)]),
    );
    const currentSyncIds = new Set(localToSyncProjectId.values());
    const projectPlaces: Record<string, ProjectPlaceV1> = {};

    for (const project of projects) {
      const syncProjectId = canonicalSyncProjectKey(project.name);
      const here: ProjectPlaceV1 = {
        archived: project.archived,
        parentId: project.parentProjectId ?? null,
      };
      projectPlaces[project.id] = here;
      // A place still to be taken up is not undone by what is sent meanwhile.
      const { archived, parentId } =
        options?.projectPlacesWaiting?.[project.id] ?? here;
      const formerIds = Object.entries(options?.projectIdMap ?? {})
        .filter(
          ([id, localId]) =>
            localId === project.id &&
            id.startsWith("syncproj_") &&
            !currentSyncIds.has(id),
        )
        .map(([id]) => id)
        .sort();
      out.push({
        id: syncProjectId,
        kind: "project",
        payload: {
          archived,
          followsPlaces: true,
          ...(formerIds.length > 0 ? { formerIds } : {}),
          instructions: project.instructions,
          name: project.name,
          parentProjectId: parentId
            ? (localToSyncProjectId.get(parentId) ?? parentId)
            : null,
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
    const conversationPlaces: Record<string, string> = {};
    for (const conv of exported.conversations) {
      if (conv.projectId) conversationPlaces[conv.id] = conv.projectId;
      const waiting = options?.conversationPlacesWaiting?.[conv.id];
      const projectId = waiting === undefined ? conv.projectId : waiting;
      const syncProjectId = projectId
        ? (localToSyncProjectId.get(projectId) ?? projectId)
        : null;
      const sanitizedMessages = conv.messages.map((msg) =>
        msg.role === "assistant"
          ? {
              ...msg,
              ...answerForOtherDevicesV1(
                stripLegacyDataImagesForCloudSync(msg.content),
              ),
            }
          : msg,
      );
      const inferredTaint =
        inferConversationTaintFromMessages(sanitizedMessages);
      const rememberedTaint = options?.conversationTaint?.[conv.id];
      const hasPrivateConnectorData = Boolean(
        conv.hasPrivateConnectorData ||
        rememberedTaint?.hasPrivateConnectorData ||
        inferredTaint.hasPrivateConnectorData,
      );
      const hasUntrustedExternalContent = Boolean(
        hasPrivateConnectorData ||
        conv.hasUntrustedExternalContent ||
        rememberedTaint?.hasUntrustedExternalContent ||
        inferredTaint.hasUntrustedExternalContent,
      );
      if (
        options?.conversationTaint &&
        (hasPrivateConnectorData || hasUntrustedExternalContent)
      ) {
        options.conversationTaint[conv.id] = {
          ...(hasPrivateConnectorData ? { hasPrivateConnectorData: true } : {}),
          ...(hasUntrustedExternalContent
            ? { hasUntrustedExternalContent: true }
            : {}),
        };
      }
      out.push({
        id: conv.id,
        kind: "conversation_delta",
        payload: {
          archived: conv.archived,
          followsPlaces: true,
          ...(hasPrivateConnectorData ? { hasPrivateConnectorData: true } : {}),
          ...(hasUntrustedExternalContent
            ? { hasUntrustedExternalContent: true }
            : {}),
          messages: sanitizedMessages,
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

    // Safe personal memories (`kind: "memory"`): profile, preferences, family, projects.
    // Google Workspace isolated, restricted/local-only, secrets, and repo diagnostics
    // are strictly filtered out by `exportMemories()`.
    const memories = this.#options.dataBridge.exportMemories?.() ?? [];
    for (const mem of memories) {
      const portableCategory = toPortableSyncMemoryCategory(
        mem.category,
        mem.slot,
      );
      if (mem.deleted === true) {
        if (options?.includeDeletions === false) continue;
        out.push({
          deleted: true,
          id: mem.id,
          kind: "memory",
          payload: {
            category: portableCategory,
            deleted: true,
            slot: mem.slot,
            text: "",
            updatedAt: mem.updatedAt,
          },
          revision: Math.max(1, revisions[`memory:${mem.id}`] ?? 1),
          updatedAt: mem.updatedAt,
        });
        continue;
      }
      out.push({
        id: mem.id,
        kind: "memory",
        payload: {
          category: portableCategory,
          ...(mem.expiresAt ? { expiresAt: mem.expiresAt } : {}),
          slot: mem.slot,
          text: mem.text,
          updatedAt: mem.updatedAt,
        },
        revision: Math.max(1, revisions[`memory:${mem.id}`] ?? 1),
        updatedAt: mem.updatedAt,
      });
    }

    // Region & Units preferences (only synced once the owner explicitly sets/saves them,
    // so untouched defaults never overwrite another device's saved preferences).
    const regionalPrefs =
      this.#options.dataBridge.exportRegionalPreferences?.();
    if (regionalPrefs?.updatedAt && regionalPrefs.updatedAt.trim().length > 0) {
      out.push({
        id: REGIONAL_PREFS_SYNC_RECORD_ID,
        kind: "favourite_models",
        payload: buildCanonicalRegionalPrefsPayload(regionalPrefs),
        revision: Math.max(
          1,
          revisions[`favourite_models:${REGIONAL_PREFS_SYNC_RECORD_ID}`] ?? 1,
        ),
        updatedAt: regionalPrefs.updatedAt,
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

    return {
      conversationPlaces,
      projectPlaces,
      records: out,
      skippedLocalOnly: exported.skippedLocalOnly,
    };
  }

  async #makeClient(
    saved: CloudSyncSavedV1,
    onPullMetadata?: (meta: {
      readonly envelopeCount: number;
      readonly nextCursor: number;
      readonly otherDevicesPresent: boolean;
    }) => void,
  ): Promise<{
    readonly client: CloudSyncModule.SyncClientV1;
    readonly paid: CloudSyncPaidLicenceV1;
  }> {
    const channel = this.#requireChannel();
    const paid = await this.#requirePaidLicence();
    if (!saved.enabled || !saved.recoveryKey) {
      throw new Error("Cloud Sync is not turned on for this computer.");
    }
    const keys = this.#cloudSync.deriveSyncKeys(saved.recoveryKey);
    const fetcher = onPullMetadata
      ? this.#createPullInspectingFetcher(onPullMetadata)
      : this.#options.fetcher;
    const client = new this.#cloudSync.SyncClientV1({
      baseUrl: channel.serviceUrl,
      deviceName: this.#deviceName,
      ...(fetcher ? { fetcher } : {}),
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
      hasPendingSetupRecovery: Boolean(
        saved.pendingSetupRecoveryKey && saved.pendingSetupRecoveryKey.trim(),
      ),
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
      ...(saved.leftBehindVaultSummary
        ? { leftBehindVaultSummary: saved.leftBehindVaultSummary }
        : {}),
      localCounts: {
        conversations: conversationCount,
        localOnlyExcluded,
        projects: projectCount,
        skills: skillCount,
      },
      ...(saved.manuallyDisabled === true ? { manuallyDisabled: true } : {}),
      ...(saved.oldestRestorePointAt
        ? { oldestRestorePointAt: saved.oldestRestorePointAt }
        : {}),
      ownerScopeShared:
        saved.ownerScopeShared === true ||
        saved.ownerScopeSharedUnverified === true,
      ...(saved.ownerScopeSharedUnverified === true
        ? { ownerScopeSharedUnverified: true }
        : {}),
      phoneWakeAlerts: saved.phoneWakeAlerts !== false,
      ...(!saved.enabled && this.#chatsOnAnotherDevice
        ? { chatsOnAnotherDevice: true }
        : {}),
      planAgreed: saved.planAgreed === true,
      ...(paid ? { planId: paid.planId, planName: paid.planName } : {}),
      ...(saved.recoveryKeyBackupPending === true
        ? { recoveryKeyBackupPending: true }
        : {}),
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
      manuallyDisabled: false,
      ownerScopeShared: false,
      phoneWakeAlerts: true,
      projectIdMap: {},
      promotedConnectors: {},
      pushedDigests: {},
      recordRevisions: {},
      schemaVersion: 1,
      syncDeletions: true,
      syncedProjects: {},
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
        ...(typeof parsed["activeOwnerId"] === "string" &&
        VALID_OWNER_SECRET_RE.test(parsed["activeOwnerId"])
          ? { activeOwnerId: parsed["activeOwnerId"] }
          : {}),
        conversationTaint: sanitizeLoadedConversationTaint(
          parsed["conversationTaint"],
        ),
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
        ...(typeof parsed["lastNamespaceId"] === "string" &&
        VALID_NAMESPACE_ID_RE.test(parsed["lastNamespaceId"])
          ? { lastNamespaceId: parsed["lastNamespaceId"] }
          : {}),
        ...(typeof parsed["lastSoloVaultCursor"] === "number" &&
        Number.isSafeInteger(parsed["lastSoloVaultCursor"]) &&
        parsed["lastSoloVaultCursor"] >= 0
          ? { lastSoloVaultCursor: parsed["lastSoloVaultCursor"] }
          : {}),
        ...(typeof parsed["lastSoloVaultEnvelopeCount"] === "number" &&
        Number.isSafeInteger(parsed["lastSoloVaultEnvelopeCount"]) &&
        parsed["lastSoloVaultEnvelopeCount"] >= 0
          ? { lastSoloVaultEnvelopeCount: parsed["lastSoloVaultEnvelopeCount"] }
          : {}),
        ...(typeof parsed["lastSyncedAt"] === "string"
          ? { lastSyncedAt: parsed["lastSyncedAt"] }
          : {}),
        ...(parsed["leftBehindVaultSummary"] &&
        typeof parsed["leftBehindVaultSummary"] === "object" &&
        !Array.isArray(parsed["leftBehindVaultSummary"]) &&
        typeof (parsed["leftBehindVaultSummary"] as Record<string, unknown>)[
          "connectorCount"
        ] === "number" &&
        typeof (parsed["leftBehindVaultSummary"] as Record<string, unknown>)[
          "briefingCount"
        ] === "number"
          ? {
              leftBehindVaultSummary: {
                briefingCount: Math.max(
                  0,
                  Math.floor(
                    (
                      parsed["leftBehindVaultSummary"] as Record<
                        string,
                        unknown
                      >
                    )["briefingCount"] as number,
                  ),
                ),
                connectorCount: Math.max(
                  0,
                  Math.floor(
                    (
                      parsed["leftBehindVaultSummary"] as Record<
                        string,
                        unknown
                      >
                    )["connectorCount"] as number,
                  ),
                ),
              },
            }
          : {}),
        ...(parsed["manuallyDisabled"] === true ||
        (parsed["enabled"] !== true && parsed["manuallyDisabled"] === undefined)
          ? { manuallyDisabled: true }
          : // Kept, or a computer that never had sync would read as opted out.
            { manuallyDisabled: false }),
        ...(typeof parsed["oldestRestorePointAt"] === "string"
          ? { oldestRestorePointAt: parsed["oldestRestorePointAt"] }
          : {}),
        ownerScopeShared:
          typeof parsed["ownerScopeShared"] === "boolean"
            ? parsed["ownerScopeShared"]
            : parsed["enabled"] === true ||
              (typeof parsed["recoveryKey"] === "string" &&
                parsed["recoveryKey"].trim().length > 0) ||
              (typeof parsed["lastNamespaceId"] === "string" &&
                VALID_NAMESPACE_ID_RE.test(parsed["lastNamespaceId"])),
        ...(parsed["ownerScopeSharedUnverified"] === true
          ? { ownerScopeSharedUnverified: true }
          : {}),
        ...(typeof parsed["ownerSecret"] === "string" &&
        VALID_OWNER_SECRET_RE.test(parsed["ownerSecret"])
          ? { ownerSecret: parsed["ownerSecret"] }
          : {}),
        ...(typeof parsed["pendingSetupRecoveryKey"] === "string" &&
        parsed["pendingSetupRecoveryKey"].trim().length > 0
          ? { pendingSetupRecoveryKey: parsed["pendingSetupRecoveryKey"] }
          : {}),
        phoneWakeAlerts: parsed["phoneWakeAlerts"] !== false,
        ...(typeof parsed["previousSharedOwnerId"] === "string" &&
        VALID_OWNER_SECRET_RE.test(parsed["previousSharedOwnerId"])
          ? { previousSharedOwnerId: parsed["previousSharedOwnerId"] }
          : {}),
        projectIdMap:
          parsed["projectIdMap"] &&
          typeof parsed["projectIdMap"] === "object" &&
          !Array.isArray(parsed["projectIdMap"])
            ? (parsed["projectIdMap"] as Record<string, string>)
            : {},
        ...(parsed["conversationPlaces"]
          ? {
              conversationPlaces: parsed["conversationPlaces"] as Record<
                string,
                string
              >,
            }
          : {}),
        ...(parsed["conversationPlacesWaiting"]
          ? {
              conversationPlacesWaiting: parsed[
                "conversationPlacesWaiting"
              ] as Record<string, string | null>,
            }
          : {}),
        ...(parsed["projectPlaces"]
          ? { projectPlaces: loadedProjectPlaces(parsed["projectPlaces"]) }
          : {}),
        ...(parsed["projectPlacesWaiting"]
          ? {
              projectPlacesWaiting: loadedProjectPlaces(
                parsed["projectPlacesWaiting"],
              ),
            }
          : {}),
        promotedConnectors: sanitizeLoadedPromotedConnectors(
          parsed["promotedConnectors"],
        ),
        ...(parsed["carried"]
          ? {
              carried: loadCarriedConnectionsV1(
                parsed["carried"],
                this.#cloudSync.readSyncedConnection,
              ),
            }
          : {}),
        ...(parsed["connectionSharing"]
          ? {
              connectionSharing: readSharingChoiceV1(
                parsed["connectionSharing"],
              ),
            }
          : {}),
        ...(Array.isArray(parsed["phonesLinked"])
          ? {
              phonesLinked: parsed["phonesLinked"]
                .filter((id): id is string => typeof id === "string")
                .slice(-MAX_LINKED_PHONES),
            }
          : {}),
        ...(parsed["planAgreed"] === true ? { planAgreed: true } : {}),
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
        ...(parsed["recoveryKeyBackupPending"] === true
          ? { recoveryKeyBackupPending: true }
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
        syncedProjects: sanitizeLoadedSyncedProjects(parsed["syncedProjects"]),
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
