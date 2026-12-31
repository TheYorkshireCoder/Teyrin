import type {
  EncryptedSyncEnvelopeV1,
  SyncDeviceSummaryV1,
  SyncSnapshotKindV1,
  SyncSnapshotSummaryV1,
} from "@teyrin/cloud-sync";

import {
  computeNextBriefingRunIso,
  type StoredCloudBriefingRunV1,
  type StoredCloudBriefingV1,
} from "./cloud-briefings.js";
import {
  defaultSingleSeatOwnerId,
  type CloudConnectorApprovalStatusV1,
  type StoredCloudConnectorApprovalV1,
  type StoredCloudConnectorV1,
  type StoredConnectorDemoteTokenV1,
} from "./cloud-connectors.js";
import type { StoredPushDeviceV1 } from "./push.js";

export interface OwnerScopeSnapshotV1 {
  readonly approvals: readonly StoredCloudConnectorApprovalV1[];
  readonly briefingRuns: readonly StoredCloudBriefingRunV1[];
  readonly briefings: readonly StoredCloudBriefingV1[];
  readonly connectors: readonly StoredCloudConnectorV1[];
  readonly pushDevices: readonly StoredPushDeviceV1[];
}

export interface OwnerScopeMigrationCommitV1 {
  readonly approvals: readonly StoredCloudConnectorApprovalV1[];
  readonly briefingRuns: readonly StoredCloudBriefingRunV1[];
  readonly briefings: readonly StoredCloudBriefingV1[];
  readonly connectors: readonly StoredCloudConnectorV1[];
  readonly fromOwnerId: string;
  readonly pushDevices: readonly StoredPushDeviceV1[];
  readonly subscriptionId: string;
  readonly toOwnerId: string;
}

export type CloudAutomationCadenceV1 =
  "daily" | "hourly" | "weekdays" | "weekly";

export interface CloudAutomationRecordV1 {
  readonly automationId: string;
  readonly cadence: CloudAutomationCadenceV1;
  readonly createdAt: string;
  readonly enabled: boolean;
  readonly hourUtc: number;
  readonly lastRunAt?: string;
  readonly minuteUtc: number;
  readonly model: string;
  readonly nextRunAt: string;
  readonly prompt: string;
  readonly subscriptionId: string;
  readonly title: string;
}

export interface CloudAutomationRunRecordV1 {
  readonly automationId: string;
  readonly model: string;
  readonly ranAt: string;
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly subscriptionId: string;
  readonly summary: string;
}

export interface SyncVaultMemberV1 {
  readonly deviceId: string;
  readonly lastSeenAt: string;
  readonly namespaceId: string;
  readonly subscriptionId: string;
}

export interface SyncStorageAdapterV1 {
  recordSubscriptionActivity(input: {
    readonly nowIso: string;
    readonly paidThroughIso: string;
    readonly subscriptionId: string;
  }): Promise<void>;
  getSubscriptionPaidThrough?(
    subscriptionId: string,
  ): Promise<string | undefined>;
  purgeLapsedSubscriptions(cutoffIso: string): Promise<number>;

  upsertDevice(input: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly nowIso: string;
    readonly platform: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly revoked: boolean;
    readonly totalActiveDevices: number;
  }>;
  listDevices(subscriptionId: string): Promise<readonly SyncDeviceSummaryV1[]>;
  revokeDevice(subscriptionId: string, deviceId: string): Promise<void>;
  isDeviceRevoked(subscriptionId: string, deviceId: string): Promise<boolean>;

  appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }>;
  pullEnvelopes(input: {
    readonly cursor: number;
    readonly deviceId?: string;
    readonly limit: number;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly nextCursor: number;
    readonly otherDevicesPresent?: boolean;
    readonly vaultDeviceCount?: number;
  }>;
  /** The newest record in a vault, or 0 when it is empty. */
  latestEnvelopeSeq(
    subscriptionId: string,
    namespaceId: string,
  ): Promise<number>;
  listVaultMembers?(
    subscriptionId: string,
    namespaceId?: string,
  ): Promise<readonly SyncVaultMemberV1[]>;

  saveSnapshot(input: {
    readonly createdAt: string;
    readonly deviceId?: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly recordCount?: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1>;
  startChunkedSnapshot(input: {
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly snapshotId: string;
  }>;
  appendSnapshotChunk(input: {
    readonly chunkIndex: number;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  commitChunkedSnapshot(input: {
    readonly deviceId?: string;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly recordCount: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1 | undefined>;
  deleteSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
  ): Promise<boolean>;
  listSnapshots(
    subscriptionId: string,
    namespaceId: string,
    nowMs: number,
  ): Promise<readonly SyncSnapshotSummaryV1[]>;
  getSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    nowMs: number,
  ): Promise<readonly EncryptedSyncEnvelopeV1[] | undefined>;
  getSnapshotChunk(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    chunkIndex: number,
    nowMs: number,
  ): Promise<
    | {
        readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
        readonly hasMore: boolean;
      }
    | undefined
  >;
  purgeExpiredSnapshots(nowIso: string): Promise<number>;
  deleteAllSubscriptionData(subscriptionId: string): Promise<void>;
  deleteMemberSyncData?(input: {
    readonly namespaceId?: string;
    readonly ownerId: string;
    readonly subscriptionId: string;
  }): Promise<void>;

  saveAutomation(record: CloudAutomationRecordV1): Promise<void>;
  listAutomations(
    subscriptionId: string,
  ): Promise<readonly CloudAutomationRecordV1[]>;
  deleteAutomation(
    subscriptionId: string,
    automationId: string,
  ): Promise<boolean>;
  listDueAutomations(
    nowIso: string,
  ): Promise<readonly CloudAutomationRecordV1[]>;
  recordAutomationRun(
    run: CloudAutomationRunRecordV1,
    nextRunAt: string,
  ): Promise<void>;
  listAutomationRuns(
    subscriptionId: string,
    automationId?: string,
  ): Promise<readonly CloudAutomationRunRecordV1[]>;
  getSubscriptionStorageUsage?(subscriptionId: string): Promise<{
    readonly namespaces: readonly string[];
    readonly totalBytes: number;
  }>;

  listCloudConnectors?(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorV1[]>;
  getCloudConnector?(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorV1 | undefined>;
  upsertCloudConnector?(record: StoredCloudConnectorV1): Promise<void>;
  compareAndSwapCloudConnectorSecret?(input: {
    readonly connectorId: string;
    readonly encryptedSecretJson: string;
    readonly expectedSecretRevision: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<boolean>;
  tryAcquireConnectorRefreshLock?(input: {
    readonly connectorId: string;
    readonly leaseUntilMs: number;
    readonly lockOwner: string;
    readonly nowMs: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  releaseConnectorRefreshLock?(input: {
    readonly connectorId: string;
    readonly lockOwner: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<void>;
  deleteCloudConnector?(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean>;
  saveConnectorDemoteToken?(
    record: StoredConnectorDemoteTokenV1,
  ): Promise<void>;
  getConnectorDemoteToken?(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredConnectorDemoteTokenV1 | undefined>;
  deleteConnectorDemoteToken?(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean>;
  confirmCloudConnectorDemote?(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  getOwnerScopeSnapshot?(
    subscriptionId: string,
    ownerId: string,
  ): Promise<OwnerScopeSnapshotV1>;
  commitOwnerScopeMigration?(input: OwnerScopeMigrationCommitV1): Promise<void>;
  createCloudConnectorApproval?(
    approval: StoredCloudConnectorApprovalV1,
  ): Promise<void>;
  getCloudConnectorApproval?(
    subscriptionId: string,
    approvalId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorApprovalV1 | undefined>;
  listPendingCloudConnectorApprovals?(
    subscriptionId: string,
    nowIso: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorApprovalV1[]>;
  claimCloudConnectorApproval?(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  finalizeCloudConnectorApproval?(input: {
    readonly approvalId: string;
    readonly expectedStatus: "in_progress" | "pending";
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly status: Exclude<
      CloudConnectorApprovalStatusV1,
      "in_progress" | "pending"
    >;
    readonly subscriptionId: string;
  }): Promise<boolean>;
  invalidatePendingCloudConnectorApprovals?(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<number>;
  purgeExpiredCloudConnectorApprovals?(nowIso: string): Promise<number>;
  updateCloudConnectorApproval?(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly resultJson?: string;
    readonly status: CloudConnectorApprovalStatusV1;
    readonly subscriptionId: string;
  }): Promise<boolean>;

  upsertPushDevice?(record: StoredPushDeviceV1): Promise<void>;
  getPushDevice?(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<StoredPushDeviceV1 | undefined>;
  listPushDevices?(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredPushDeviceV1[]>;
  deletePushDevice?(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<boolean>;

  upsertCloudBriefing?(record: StoredCloudBriefingV1): Promise<void>;
  getCloudBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<StoredCloudBriefingV1 | undefined>;
  listCloudBriefings?(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudBriefingV1[]>;
  deleteCloudBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<boolean>;
  listDueCloudBriefings?(
    nowIso: string,
    limit: number,
  ): Promise<readonly StoredCloudBriefingV1[]>;
  listSubscriptionsWithPausedCloudBriefings?(
    pausedReason: string,
    limit: number,
  ): Promise<readonly string[]>;
  claimDueCloudBriefings?(input: {
    readonly claimOwner: string;
    readonly claimUntilIso: string;
    readonly limit: number;
    readonly nowIso: string;
  }): Promise<readonly StoredCloudBriefingV1[]>;
  pauseCloudBriefing?(input: {
    readonly briefingId: string;
    readonly ownerId?: string;
    readonly pausedReason: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void>;
  resumePausedCloudBriefingsForSubscription?(
    subscriptionId: string,
    nowIso: string,
  ): Promise<number>;
  updateCloudBriefingSchedule?(input: {
    readonly briefingId: string;
    readonly claimOwner?: string;
    readonly lastRunAt: string;
    readonly nextRunAt: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void>;
  createCloudBriefingRun?(run: StoredCloudBriefingRunV1): Promise<void>;
  listCloudBriefingRuns?(input: {
    readonly briefingId?: string;
    readonly limit: number;
    readonly nowIso: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<readonly StoredCloudBriefingRunV1[]>;
  deleteCloudBriefingRunsForBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<number>;
  purgeExpiredCloudBriefingRuns?(nowIso: string): Promise<number>;
}

interface StoredEnvelopeRow {
  readonly deviceId: string;
  readonly envelope: EncryptedSyncEnvelopeV1;
  readonly namespaceId: string;
  readonly seq: number;
  readonly subscriptionId: string;
}

interface StoredSnapshotRow {
  readonly chunks: EncryptedSyncEnvelopeV1[][];
  readonly namespaceId: string;
  status: "complete" | "pending";
  readonly subscriptionId: string;
  summary: SyncSnapshotSummaryV1;
}

/** Deterministic in-memory storage adapter for tests and local simulation. */
export class InMemorySyncStorageV1 implements SyncStorageAdapterV1 {
  readonly #subscriptions = new Map<string, string>();
  readonly #devices = new Map<string, SyncDeviceSummaryV1>();
  readonly #envelopes: StoredEnvelopeRow[] = [];
  readonly #snapshots = new Map<string, StoredSnapshotRow>();
  readonly #vaultMembers = new Map<string, SyncVaultMemberV1>();
  readonly #automations = new Map<string, CloudAutomationRecordV1>();
  readonly #runs: CloudAutomationRunRecordV1[] = [];
  readonly #cloudConnectors = new Map<string, StoredCloudConnectorV1>();
  readonly #connectorDemoteTokens = new Map<
    string,
    StoredConnectorDemoteTokenV1
  >();
  readonly #connectorRefreshLocks = new Map<
    string,
    { readonly owner: string; readonly untilMs: number }
  >();
  readonly #cloudApprovals = new Map<string, StoredCloudConnectorApprovalV1>();
  readonly #pushDevices = new Map<string, StoredPushDeviceV1>();
  readonly #cloudBriefings = new Map<string, StoredCloudBriefingV1>();
  readonly #cloudBriefingRuns: StoredCloudBriefingRunV1[] = [];
  #seq = 0;

  async recordSubscriptionActivity(input: {
    readonly nowIso: string;
    readonly paidThroughIso: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const existing = this.#subscriptions.get(input.subscriptionId);
    const paidMs = Date.parse(input.paidThroughIso);
    const nowMs = Date.parse(input.nowIso);
    const existingMs = existing ? Date.parse(existing) : Number.NaN;
    const advanced =
      !existing ||
      (Number.isFinite(paidMs) &&
        (!Number.isFinite(existingMs) || paidMs > existingMs));
    if (advanced || input.paidThroughIso > (existing ?? "")) {
      this.#subscriptions.set(input.subscriptionId, input.paidThroughIso);
    }
    if (
      advanced &&
      Number.isFinite(paidMs) &&
      Number.isFinite(nowMs) &&
      paidMs > nowMs
    ) {
      await this.resumePausedCloudBriefingsForSubscription(
        input.subscriptionId,
        input.nowIso,
      );
    }
  }

  async getSubscriptionPaidThrough(
    subscriptionId: string,
  ): Promise<string | undefined> {
    return this.#subscriptions.get(subscriptionId);
  }

  async purgeLapsedSubscriptions(cutoffIso: string): Promise<number> {
    const cutoffMs = Date.parse(cutoffIso);
    let purged = 0;
    for (const [subId, paidThroughIso] of [...this.#subscriptions.entries()]) {
      if (Date.parse(paidThroughIso) <= cutoffMs) {
        await this.deleteAllSubscriptionData(subId);
        purged += 1;
      }
    }
    return purged;
  }

  #deviceKey(subscriptionId: string, deviceId: string): string {
    return `${subscriptionId}\0${deviceId}`;
  }

  async upsertDevice(input: {
    readonly deviceId: string;
    readonly deviceName: string;
    readonly nowIso: string;
    readonly platform: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly revoked: boolean;
    readonly totalActiveDevices: number;
  }> {
    const key = this.#deviceKey(input.subscriptionId, input.deviceId);
    const existing = this.#devices.get(key);
    if (existing?.revoked) {
      return {
        revoked: true,
        totalActiveDevices: (
          await this.listDevices(input.subscriptionId)
        ).filter((d) => !d.revoked).length,
      };
    }
    this.#devices.set(key, {
      deviceId: input.deviceId,
      lastSeenAt: input.nowIso,
      name: input.deviceName,
      platform: input.platform,
      revoked: false,
    });
    const activeCount = (await this.listDevices(input.subscriptionId)).filter(
      (d) => !d.revoked,
    ).length;
    return { revoked: false, totalActiveDevices: activeCount };
  }

  async listDevices(
    subscriptionId: string,
  ): Promise<readonly SyncDeviceSummaryV1[]> {
    const prefix = `${subscriptionId}\0`;
    const out: SyncDeviceSummaryV1[] = [];
    for (const [key, value] of this.#devices.entries()) {
      if (key.startsWith(prefix)) out.push(value);
    }
    return out;
  }

  async revokeDevice(subscriptionId: string, deviceId: string): Promise<void> {
    const key = this.#deviceKey(subscriptionId, deviceId);
    const existing = this.#devices.get(key);
    this.#devices.set(key, {
      deviceId,
      lastSeenAt: existing?.lastSeenAt ?? new Date().toISOString(),
      name: existing?.name ?? "Revoked device",
      platform: existing?.platform ?? "unknown",
      revoked: true,
    });
    const trimmedDeviceId = deviceId.trim();
    if (trimmedDeviceId) {
      const subPrefix = `${subscriptionId}\0`;
      for (const [memberKey, member] of [...this.#vaultMembers.entries()]) {
        if (
          memberKey.startsWith(subPrefix) &&
          member.deviceId === trimmedDeviceId
        ) {
          this.#vaultMembers.delete(memberKey);
        }
      }
    }
  }

  async isDeviceRevoked(
    subscriptionId: string,
    deviceId: string,
  ): Promise<boolean> {
    return (
      this.#devices.get(this.#deviceKey(subscriptionId, deviceId))?.revoked ===
      true
    );
  }

  #vaultMemberKey(
    subscriptionId: string,
    namespaceId: string,
    deviceId: string,
  ): string {
    return `${subscriptionId}\0${namespaceId}\0${deviceId}`;
  }

  #vaultExists(subscriptionId: string, namespaceId: string): boolean {
    const hasEnvelope = this.#envelopes.some(
      (row) =>
        row.subscriptionId === subscriptionId &&
        row.namespaceId === namespaceId,
    );
    if (hasEnvelope) return true;
    for (const row of this.#snapshots.values()) {
      if (
        row.status === "complete" &&
        row.subscriptionId === subscriptionId &&
        row.namespaceId === namespaceId
      ) {
        return true;
      }
    }
    return false;
  }

  #recordVaultMember(
    subscriptionId: string,
    namespaceId: string,
    deviceId: string,
    nowIso: string,
  ): void {
    const trimmed = deviceId.trim();
    if (!trimmed) return;
    if (
      this.#devices.get(this.#deviceKey(subscriptionId, trimmed))?.revoked ===
      true
    ) {
      return;
    }
    this.#vaultMembers.set(
      this.#vaultMemberKey(subscriptionId, namespaceId, trimmed),
      {
        deviceId: trimmed,
        lastSeenAt: nowIso,
        namespaceId,
        subscriptionId,
      },
    );
  }

  #pruneOrphanVaultMembers(subscriptionId: string, namespaceId: string): void {
    if (this.#vaultExists(subscriptionId, namespaceId)) return;
    const prefix = `${subscriptionId}\0${namespaceId}\0`;
    for (const key of [...this.#vaultMembers.keys()]) {
      if (key.startsWith(prefix)) {
        this.#vaultMembers.delete(key);
      }
    }
  }

  #computeActiveVaultDevices(
    subscriptionId: string,
    namespaceId: string,
  ): Set<string> {
    const active = new Set<string>();
    const prefix = `${subscriptionId}\0${namespaceId}\0`;
    for (const [key, member] of this.#vaultMembers.entries()) {
      if (!key.startsWith(prefix)) continue;
      const id = member.deviceId.trim();
      if (!id) continue;
      if (
        this.#devices.get(this.#deviceKey(subscriptionId, id))?.revoked === true
      ) {
        continue;
      }
      active.add(id);
    }
    for (const row of this.#envelopes) {
      if (
        row.subscriptionId !== subscriptionId ||
        row.namespaceId !== namespaceId
      ) {
        continue;
      }
      const id = row.deviceId.trim();
      if (!id) continue;
      if (
        this.#devices.get(this.#deviceKey(subscriptionId, id))?.revoked === true
      ) {
        continue;
      }
      active.add(id);
    }
    return active;
  }

  async listVaultMembers(
    subscriptionId: string,
    namespaceId?: string,
  ): Promise<readonly SyncVaultMemberV1[]> {
    const prefix =
      namespaceId !== undefined
        ? `${subscriptionId}\0${namespaceId}\0`
        : `${subscriptionId}\0`;
    const out: SyncVaultMemberV1[] = [];
    for (const [key, member] of this.#vaultMembers.entries()) {
      if (key.startsWith(prefix)) {
        out.push(member);
      }
    }
    return out;
  }

  async appendEnvelopes(input: {
    readonly deviceId: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{ readonly accepted: number; readonly cursor: number }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    this.#recordVaultMember(
      input.subscriptionId,
      input.namespaceId,
      input.deviceId,
      nowIso,
    );
    let accepted = 0;
    for (const envelope of input.envelopes) {
      const duplicate = this.#envelopes.some(
        (row) =>
          row.subscriptionId === input.subscriptionId &&
          row.namespaceId === input.namespaceId &&
          row.deviceId === input.deviceId &&
          row.envelope.id === envelope.id &&
          row.envelope.revision === envelope.revision,
      );
      if (duplicate) continue;
      // Prune superseded older revisions from the same device so storage stays bounded.
      for (let i = this.#envelopes.length - 1; i >= 0; i -= 1) {
        const existing = this.#envelopes[i];
        if (
          existing &&
          existing.subscriptionId === input.subscriptionId &&
          existing.namespaceId === input.namespaceId &&
          existing.deviceId === input.deviceId &&
          existing.envelope.id === envelope.id &&
          existing.envelope.revision < envelope.revision
        ) {
          this.#envelopes.splice(i, 1);
        }
      }
      this.#seq += 1;
      this.#envelopes.push({
        deviceId: input.deviceId,
        envelope,
        namespaceId: input.namespaceId,
        seq: this.#seq,
        subscriptionId: input.subscriptionId,
      });
      accepted += 1;
    }
    return { accepted, cursor: this.#seq };
  }

  async latestEnvelopeSeq(
    subscriptionId: string,
    namespaceId: string,
  ): Promise<number> {
    return this.#envelopes
      .filter(
        (row) =>
          row.subscriptionId === subscriptionId &&
          row.namespaceId === namespaceId,
      )
      .reduce((latest, row) => Math.max(latest, row.seq), 0);
  }

  async pullEnvelopes(input: {
    readonly cursor: number;
    readonly deviceId?: string;
    readonly limit: number;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly nextCursor: number;
    readonly otherDevicesPresent: boolean;
    readonly vaultDeviceCount: number;
  }> {
    const callerDeviceId = input.deviceId?.trim() ?? "";
    if (
      callerDeviceId &&
      this.#vaultExists(input.subscriptionId, input.namespaceId)
    ) {
      this.#recordVaultMember(
        input.subscriptionId,
        input.namespaceId,
        callerDeviceId,
        input.nowIso ?? new Date().toISOString(),
      );
    }
    const matching = this.#envelopes
      .filter(
        (row) =>
          row.subscriptionId === input.subscriptionId &&
          row.namespaceId === input.namespaceId &&
          row.seq > input.cursor,
      )
      .slice(0, input.limit);
    const nextCursor = matching.at(-1)?.seq ?? input.cursor;
    const activeDevices = this.#computeActiveVaultDevices(
      input.subscriptionId,
      input.namespaceId,
    );
    const otherDevicesPresent = callerDeviceId
      ? [...activeDevices].some((id) => id !== callerDeviceId)
      : activeDevices.size > 1;
    return {
      envelopes: matching.map((row) => row.envelope),
      nextCursor,
      otherDevicesPresent,
      vaultDeviceCount: activeDevices.size,
    };
  }

  async saveSnapshot(input: {
    readonly createdAt: string;
    readonly deviceId?: string;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly recordCount?: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1> {
    const summary: SyncSnapshotSummaryV1 = {
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      ...(input.kind ? { kind: input.kind } : {}),
      label: input.label,
      recordCount: input.recordCount ?? input.envelopes.length,
      snapshotId: input.snapshotId,
    };
    this.#snapshots.set(input.snapshotId, {
      chunks: [[...input.envelopes]],
      namespaceId: input.namespaceId,
      status: "complete",
      subscriptionId: input.subscriptionId,
      summary,
    });
    if (input.deviceId) {
      this.#recordVaultMember(
        input.subscriptionId,
        input.namespaceId,
        input.deviceId,
        input.createdAt,
      );
    }
    return summary;
  }

  async startChunkedSnapshot(input: {
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly kind?: SyncSnapshotKindV1;
    readonly label: string;
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<{
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly snapshotId: string;
  }> {
    this.#snapshots.set(input.snapshotId, {
      chunks: [],
      namespaceId: input.namespaceId,
      status: "pending",
      subscriptionId: input.subscriptionId,
      summary: {
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        ...(input.kind ? { kind: input.kind } : {}),
        label: input.label,
        recordCount: 0,
        snapshotId: input.snapshotId,
      },
    });
    return {
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      snapshotId: input.snapshotId,
    };
  }

  async appendSnapshotChunk(input: {
    readonly chunkIndex: number;
    readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
    readonly namespaceId: string;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const row = this.#snapshots.get(input.snapshotId);
    if (
      !row ||
      row.subscriptionId !== input.subscriptionId ||
      row.namespaceId !== input.namespaceId ||
      row.status !== "pending"
    ) {
      return false;
    }
    row.chunks[input.chunkIndex] = [...input.envelopes];
    return true;
  }

  async commitChunkedSnapshot(input: {
    readonly deviceId?: string;
    readonly namespaceId: string;
    readonly nowIso?: string;
    readonly recordCount: number;
    readonly snapshotId: string;
    readonly subscriptionId: string;
  }): Promise<SyncSnapshotSummaryV1 | undefined> {
    const row = this.#snapshots.get(input.snapshotId);
    if (
      !row ||
      row.subscriptionId !== input.subscriptionId ||
      row.namespaceId !== input.namespaceId
    ) {
      return undefined;
    }
    row.status = "complete";
    row.summary = { ...row.summary, recordCount: input.recordCount };
    if (input.deviceId) {
      this.#recordVaultMember(
        input.subscriptionId,
        input.namespaceId,
        input.deviceId,
        input.nowIso ?? row.summary.createdAt,
      );
    }
    return row.summary;
  }

  async deleteSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
  ): Promise<boolean> {
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId
    ) {
      return false;
    }
    const deleted = this.#snapshots.delete(snapshotId);
    if (deleted) {
      this.#pruneOrphanVaultMembers(subscriptionId, namespaceId);
    }
    return deleted;
  }

  async listSnapshots(
    subscriptionId: string,
    namespaceId: string,
    nowMs: number,
  ): Promise<readonly SyncSnapshotSummaryV1[]> {
    const out: SyncSnapshotSummaryV1[] = [];
    for (const row of this.#snapshots.values()) {
      if (
        row.status === "complete" &&
        row.subscriptionId === subscriptionId &&
        row.namespaceId === namespaceId &&
        Date.parse(row.summary.expiresAt) > nowMs
      ) {
        out.push(row.summary);
      }
    }
    return out;
  }

  async getSnapshot(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    nowMs: number,
  ): Promise<readonly EncryptedSyncEnvelopeV1[] | undefined> {
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.status !== "complete" ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId ||
      Date.parse(row.summary.expiresAt) <= nowMs
    ) {
      return undefined;
    }
    return row.chunks.flat();
  }

  async getSnapshotChunk(
    subscriptionId: string,
    namespaceId: string,
    snapshotId: string,
    chunkIndex: number,
    nowMs: number,
  ): Promise<
    | {
        readonly envelopes: readonly EncryptedSyncEnvelopeV1[];
        readonly hasMore: boolean;
      }
    | undefined
  > {
    const row = this.#snapshots.get(snapshotId);
    if (
      !row ||
      row.status !== "complete" ||
      row.subscriptionId !== subscriptionId ||
      row.namespaceId !== namespaceId ||
      Date.parse(row.summary.expiresAt) <= nowMs
    ) {
      return undefined;
    }
    const envelopes = row.chunks[chunkIndex] ?? [];
    return {
      envelopes,
      hasMore: chunkIndex + 1 < row.chunks.length,
    };
  }

  async purgeExpiredSnapshots(nowIso: string): Promise<number> {
    const nowMs = Date.parse(nowIso);
    let purged = 0;
    const touchedVaults = new Set<string>();
    for (const [id, row] of this.#snapshots.entries()) {
      if (Date.parse(row.summary.expiresAt) <= nowMs) {
        this.#snapshots.delete(id);
        touchedVaults.add(`${row.subscriptionId}\0${row.namespaceId}`);
        purged += 1;
      }
    }
    for (const vaultKey of touchedVaults) {
      const sep = vaultKey.indexOf("\0");
      if (sep > 0) {
        this.#pruneOrphanVaultMembers(
          vaultKey.slice(0, sep),
          vaultKey.slice(sep + 1),
        );
      }
    }
    return purged;
  }

  async deleteAllSubscriptionData(subscriptionId: string): Promise<void> {
    this.#subscriptions.delete(subscriptionId);
    const prefix = `${subscriptionId}\0`;
    for (const key of [...this.#devices.keys()]) {
      if (key.startsWith(prefix)) this.#devices.delete(key);
    }
    for (const key of [...this.#vaultMembers.keys()]) {
      if (key.startsWith(prefix)) this.#vaultMembers.delete(key);
    }
    for (let i = this.#envelopes.length - 1; i >= 0; i -= 1) {
      if (this.#envelopes[i]?.subscriptionId === subscriptionId) {
        this.#envelopes.splice(i, 1);
      }
    }
    for (const [id, row] of [...this.#snapshots.entries()]) {
      if (row.subscriptionId === subscriptionId) this.#snapshots.delete(id);
    }
    for (const [id, auto] of [...this.#automations.entries()]) {
      if (auto.subscriptionId === subscriptionId) this.#automations.delete(id);
    }
    for (let i = this.#runs.length - 1; i >= 0; i -= 1) {
      if (this.#runs[i]?.subscriptionId === subscriptionId) {
        this.#runs.splice(i, 1);
      }
    }
    for (const [key, conn] of [...this.#cloudConnectors.entries()]) {
      if (conn.subscriptionId === subscriptionId) {
        this.#cloudConnectors.delete(key);
        this.#connectorRefreshLocks.delete(key);
        this.#connectorDemoteTokens.delete(key);
      }
    }
    for (const [key, token] of [...this.#connectorDemoteTokens.entries()]) {
      if (token.subscriptionId === subscriptionId) {
        this.#connectorDemoteTokens.delete(key);
      }
    }
    for (const [id, appr] of [...this.#cloudApprovals.entries()]) {
      if (appr.subscriptionId === subscriptionId) {
        this.#cloudApprovals.delete(id);
      }
    }
    for (const [key, dev] of [...this.#pushDevices.entries()]) {
      if (dev.subscriptionId === subscriptionId) {
        this.#pushDevices.delete(key);
      }
    }
    for (const [key, briefing] of [...this.#cloudBriefings.entries()]) {
      if (briefing.subscriptionId === subscriptionId) {
        this.#cloudBriefings.delete(key);
      }
    }
    for (let i = this.#cloudBriefingRuns.length - 1; i >= 0; i -= 1) {
      if (this.#cloudBriefingRuns[i]?.subscriptionId === subscriptionId) {
        this.#cloudBriefingRuns.splice(i, 1);
      }
    }
  }

  async deleteMemberSyncData(input: {
    readonly namespaceId?: string;
    readonly ownerId: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const { namespaceId, ownerId, subscriptionId } = input;
    for (const [key, conn] of [...this.#cloudConnectors.entries()]) {
      if (conn.subscriptionId === subscriptionId && conn.ownerId === ownerId) {
        this.#cloudConnectors.delete(key);
        this.#connectorRefreshLocks.delete(key);
        this.#connectorDemoteTokens.delete(key);
      }
    }
    for (const [key, token] of [...this.#connectorDemoteTokens.entries()]) {
      if (
        token.subscriptionId === subscriptionId &&
        token.ownerId === ownerId
      ) {
        this.#connectorDemoteTokens.delete(key);
      }
    }
    for (const [id, appr] of [...this.#cloudApprovals.entries()]) {
      if (appr.subscriptionId === subscriptionId && appr.ownerId === ownerId) {
        this.#cloudApprovals.delete(id);
      }
    }
    for (const [key, dev] of [...this.#pushDevices.entries()]) {
      if (dev.subscriptionId === subscriptionId && dev.ownerId === ownerId) {
        this.#pushDevices.delete(key);
      }
    }
    for (const [key, briefing] of [...this.#cloudBriefings.entries()]) {
      if (
        briefing.subscriptionId === subscriptionId &&
        briefing.ownerId === ownerId
      ) {
        this.#cloudBriefings.delete(key);
      }
    }
    for (let i = this.#cloudBriefingRuns.length - 1; i >= 0; i -= 1) {
      const row = this.#cloudBriefingRuns[i];
      if (
        row &&
        row.subscriptionId === subscriptionId &&
        row.ownerId === ownerId
      ) {
        this.#cloudBriefingRuns.splice(i, 1);
      }
    }
    if (namespaceId) {
      for (let i = this.#envelopes.length - 1; i >= 0; i -= 1) {
        const env = this.#envelopes[i];
        if (
          env &&
          env.subscriptionId === subscriptionId &&
          env.namespaceId === namespaceId
        ) {
          this.#envelopes.splice(i, 1);
        }
      }
      for (const [id, row] of [...this.#snapshots.entries()]) {
        if (
          row.subscriptionId === subscriptionId &&
          row.namespaceId === namespaceId
        ) {
          this.#snapshots.delete(id);
        }
      }
      const memberPrefix = `${subscriptionId}\0${namespaceId}\0`;
      for (const key of [...this.#vaultMembers.keys()]) {
        if (key.startsWith(memberPrefix)) {
          this.#vaultMembers.delete(key);
        }
      }
    }
  }

  async saveAutomation(record: CloudAutomationRecordV1): Promise<void> {
    this.#automations.set(record.automationId, record);
  }

  async listAutomations(
    subscriptionId: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    return [...this.#automations.values()].filter(
      (item) => item.subscriptionId === subscriptionId,
    );
  }

  async deleteAutomation(
    subscriptionId: string,
    automationId: string,
  ): Promise<boolean> {
    const existing = this.#automations.get(automationId);
    if (!existing || existing.subscriptionId !== subscriptionId) return false;
    return this.#automations.delete(automationId);
  }

  async listDueAutomations(
    nowIso: string,
  ): Promise<readonly CloudAutomationRecordV1[]> {
    const nowMs = Date.parse(nowIso);
    return [...this.#automations.values()].filter(
      (item) => item.enabled && Date.parse(item.nextRunAt) <= nowMs,
    );
  }

  async recordAutomationRun(
    run: CloudAutomationRunRecordV1,
    nextRunAt: string,
  ): Promise<void> {
    this.#runs.push(run);
    const existing = this.#automations.get(run.automationId);
    if (existing) {
      this.#automations.set(run.automationId, {
        ...existing,
        lastRunAt: run.ranAt,
        nextRunAt,
      });
    }
  }

  async listAutomationRuns(
    subscriptionId: string,
    automationId?: string,
  ): Promise<readonly CloudAutomationRunRecordV1[]> {
    return this.#runs.filter(
      (run) =>
        run.subscriptionId === subscriptionId &&
        (!automationId || run.automationId === automationId),
    );
  }

  async getSubscriptionStorageUsage(subscriptionId: string): Promise<{
    readonly namespaces: readonly string[];
    readonly totalBytes: number;
  }> {
    const namespaces = new Set<string>();
    let totalBytes = 0;
    for (const row of this.#envelopes) {
      if (row.subscriptionId !== subscriptionId) continue;
      namespaces.add(row.namespaceId);
      totalBytes += Buffer.byteLength(JSON.stringify(row.envelope), "utf8");
    }
    for (const row of this.#snapshots.values()) {
      if (row.subscriptionId !== subscriptionId) continue;
      namespaces.add(row.namespaceId);
      for (const chunk of row.chunks) {
        totalBytes += Buffer.byteLength(JSON.stringify(chunk), "utf8");
      }
    }
    return { namespaces: [...namespaces], totalBytes };
  }

  #resolveOwner(subscriptionId: string, ownerId?: string): string {
    return ownerId !== undefined
      ? ownerId
      : defaultSingleSeatOwnerId(subscriptionId);
  }

  #connectorKey(
    subscriptionId: string,
    ownerId: string,
    connectorId: string,
  ): string {
    return `${subscriptionId}\0${ownerId}\0${connectorId}`;
  }

  #pushDeviceKey(
    subscriptionId: string,
    ownerId: string,
    deviceId: string,
  ): string {
    return `${subscriptionId}\0${ownerId}\0${deviceId}`;
  }

  #briefingKey(
    subscriptionId: string,
    ownerId: string,
    briefingId: string,
  ): string {
    return `${subscriptionId}\0${ownerId}\0${briefingId}`;
  }

  async listCloudConnectors(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return [...this.#cloudConnectors.values()]
      .filter(
        (c) =>
          c.subscriptionId === subscriptionId && c.ownerId === resolvedOwner,
      )
      .sort((a, b) => a.connectorId.localeCompare(b.connectorId));
  }

  async getCloudConnector(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#cloudConnectors.get(
      this.#connectorKey(subscriptionId, resolvedOwner, connectorId),
    );
  }

  async upsertCloudConnector(record: StoredCloudConnectorV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    const key = this.#connectorKey(
      record.subscriptionId,
      ownerId,
      record.connectorId,
    );
    this.#cloudConnectors.set(key, { ...record, ownerId });
    this.#connectorDemoteTokens.delete(key);
  }

  async compareAndSwapCloudConnectorSecret(input: {
    readonly connectorId: string;
    readonly encryptedSecretJson: string;
    readonly expectedSecretRevision: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#connectorKey(
      input.subscriptionId,
      resolvedOwner,
      input.connectorId,
    );
    const existing = this.#cloudConnectors.get(key);
    if (!existing || existing.secretRevision !== input.expectedSecretRevision) {
      return false;
    }
    this.#cloudConnectors.set(key, {
      ...existing,
      encryptedSecretJson: input.encryptedSecretJson,
      secretRevision: existing.secretRevision + 1,
      updatedAt: input.updatedAt,
    });
    this.#connectorDemoteTokens.delete(key);
    return true;
  }

  async tryAcquireConnectorRefreshLock(input: {
    readonly connectorId: string;
    readonly leaseUntilMs: number;
    readonly lockOwner: string;
    readonly nowMs: number;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#connectorKey(
      input.subscriptionId,
      resolvedOwner,
      input.connectorId,
    );
    if (!this.#cloudConnectors.has(key)) {
      return false;
    }
    const existing = this.#connectorRefreshLocks.get(key);
    if (
      existing &&
      existing.untilMs > input.nowMs &&
      existing.owner !== input.lockOwner
    ) {
      return false;
    }
    this.#connectorRefreshLocks.set(key, {
      owner: input.lockOwner,
      untilMs: input.leaseUntilMs,
    });
    return true;
  }

  async releaseConnectorRefreshLock(input: {
    readonly connectorId: string;
    readonly lockOwner: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#connectorKey(
      input.subscriptionId,
      resolvedOwner,
      input.connectorId,
    );
    const existing = this.#connectorRefreshLocks.get(key);
    if (existing?.owner === input.lockOwner) {
      this.#connectorRefreshLocks.delete(key);
    }
  }

  async deleteCloudConnector(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const key = this.#connectorKey(subscriptionId, resolvedOwner, connectorId);
    this.#connectorRefreshLocks.delete(key);
    this.#connectorDemoteTokens.delete(key);
    return this.#cloudConnectors.delete(key);
  }

  async saveConnectorDemoteToken(
    record: StoredConnectorDemoteTokenV1,
  ): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    const key = this.#connectorKey(
      record.subscriptionId,
      ownerId,
      record.connectorId,
    );
    this.#connectorDemoteTokens.set(key, { ...record, ownerId });
  }

  async getConnectorDemoteToken(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<StoredConnectorDemoteTokenV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#connectorDemoteTokens.get(
      this.#connectorKey(subscriptionId, resolvedOwner, connectorId),
    );
  }

  async deleteConnectorDemoteToken(
    subscriptionId: string,
    connectorId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#connectorDemoteTokens.delete(
      this.#connectorKey(subscriptionId, resolvedOwner, connectorId),
    );
  }

  async confirmCloudConnectorDemote(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#connectorKey(
      input.subscriptionId,
      resolvedOwner,
      input.connectorId,
    );
    this.#connectorDemoteTokens.delete(key);
    if (!this.#cloudConnectors.has(key)) {
      return false;
    }
    await this.invalidatePendingCloudConnectorApprovals({
      connectorId: input.connectorId,
      ownerId: resolvedOwner,
      resolvedAt: input.resolvedAt,
      subscriptionId: input.subscriptionId,
    });
    this.#connectorRefreshLocks.delete(key);
    return this.#cloudConnectors.delete(key);
  }

  async getOwnerScopeSnapshot(
    subscriptionId: string,
    ownerId: string,
  ): Promise<OwnerScopeSnapshotV1> {
    const connectors = [...this.#cloudConnectors.values()]
      .filter(
        (c) => c.subscriptionId === subscriptionId && c.ownerId === ownerId,
      )
      .sort((a, b) => a.connectorId.localeCompare(b.connectorId));
    const approvals = [...this.#cloudApprovals.values()].filter(
      (a) => a.subscriptionId === subscriptionId && a.ownerId === ownerId,
    );
    const briefings = [...this.#cloudBriefings.values()]
      .filter(
        (b) => b.subscriptionId === subscriptionId && b.ownerId === ownerId,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const briefingRuns = this.#cloudBriefingRuns.filter(
      (r) => r.subscriptionId === subscriptionId && r.ownerId === ownerId,
    );
    const pushDevices = [...this.#pushDevices.values()]
      .filter(
        (d) => d.subscriptionId === subscriptionId && d.ownerId === ownerId,
      )
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    return {
      approvals,
      briefingRuns,
      briefings,
      connectors,
      pushDevices,
    };
  }

  async commitOwnerScopeMigration(
    input: OwnerScopeMigrationCommitV1,
  ): Promise<void> {
    const { fromOwnerId, subscriptionId, toOwnerId } = input;

    for (const [key, token] of [...this.#connectorDemoteTokens.entries()]) {
      if (
        token.subscriptionId === subscriptionId &&
        token.ownerId === fromOwnerId
      ) {
        this.#connectorDemoteTokens.delete(key);
      }
    }

    for (const conn of input.connectors) {
      const targetKey = this.#connectorKey(
        subscriptionId,
        toOwnerId,
        conn.connectorId,
      );
      const sourceKey = this.#connectorKey(
        subscriptionId,
        fromOwnerId,
        conn.connectorId,
      );
      this.#cloudConnectors.set(targetKey, { ...conn, ownerId: toOwnerId });
      this.#connectorDemoteTokens.delete(targetKey);
      this.#cloudConnectors.delete(sourceKey);
      this.#connectorRefreshLocks.delete(sourceKey);
    }

    for (const appr of input.approvals) {
      const existing = this.#cloudApprovals.get(appr.approvalId);
      if (
        existing &&
        existing.subscriptionId === subscriptionId &&
        existing.ownerId === fromOwnerId
      ) {
        this.#cloudApprovals.set(appr.approvalId, {
          ...appr,
          ownerId: toOwnerId,
        });
      }
    }

    for (const briefing of input.briefings) {
      const targetKey = this.#briefingKey(
        subscriptionId,
        toOwnerId,
        briefing.id,
      );
      const sourceKey = this.#briefingKey(
        subscriptionId,
        fromOwnerId,
        briefing.id,
      );
      this.#cloudBriefings.set(targetKey, {
        ...briefing,
        claimOwner: null,
        claimUntilMs: null,
        ownerId: toOwnerId,
      });
      this.#cloudBriefings.delete(sourceKey);
    }

    const runById = new Map(input.briefingRuns.map((r) => [r.id, r]));
    for (let i = 0; i < this.#cloudBriefingRuns.length; i += 1) {
      const existing = this.#cloudBriefingRuns[i];
      if (
        existing &&
        existing.subscriptionId === subscriptionId &&
        existing.ownerId === fromOwnerId
      ) {
        const migrated = runById.get(existing.id);
        if (migrated) {
          this.#cloudBriefingRuns[i] = { ...migrated, ownerId: toOwnerId };
        }
      }
    }

    for (const dev of input.pushDevices) {
      const targetKey = this.#pushDeviceKey(
        subscriptionId,
        toOwnerId,
        dev.deviceId,
      );
      const sourceKey = this.#pushDeviceKey(
        subscriptionId,
        fromOwnerId,
        dev.deviceId,
      );
      this.#pushDevices.set(targetKey, { ...dev, ownerId: toOwnerId });
      this.#pushDevices.delete(sourceKey);
    }
  }

  async createCloudConnectorApproval(
    approval: StoredCloudConnectorApprovalV1,
  ): Promise<void> {
    const ownerId =
      approval.ownerId || defaultSingleSeatOwnerId(approval.subscriptionId);
    this.#cloudApprovals.set(approval.approvalId, { ...approval, ownerId });
  }

  async getCloudConnectorApproval(
    subscriptionId: string,
    approvalId: string,
    ownerId?: string,
  ): Promise<StoredCloudConnectorApprovalV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const found = this.#cloudApprovals.get(approvalId);
    if (
      !found ||
      found.subscriptionId !== subscriptionId ||
      found.ownerId !== resolvedOwner
    ) {
      return undefined;
    }
    return found;
  }

  async listPendingCloudConnectorApprovals(
    subscriptionId: string,
    nowIso: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudConnectorApprovalV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    const nowMs = Date.parse(nowIso);
    return [...this.#cloudApprovals.values()].filter(
      (a) =>
        a.subscriptionId === subscriptionId &&
        a.ownerId === resolvedOwner &&
        a.status === "pending" &&
        Date.parse(a.expiresAt) > nowMs,
    );
  }

  async claimCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const existing = this.#cloudApprovals.get(input.approvalId);
    if (
      !existing ||
      existing.subscriptionId !== input.subscriptionId ||
      existing.ownerId !== resolvedOwner ||
      existing.status !== "pending"
    ) {
      return false;
    }
    this.#cloudApprovals.set(input.approvalId, {
      ...existing,
      status: "in_progress",
    });
    return true;
  }

  async finalizeCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly expectedStatus: "in_progress" | "pending";
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly status: Exclude<
      CloudConnectorApprovalStatusV1,
      "in_progress" | "pending"
    >;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const existing = this.#cloudApprovals.get(input.approvalId);
    if (
      !existing ||
      existing.subscriptionId !== input.subscriptionId ||
      existing.ownerId !== resolvedOwner ||
      existing.status !== input.expectedStatus
    ) {
      return false;
    }
    const { resultJson: _wipedResult, ...withoutResult } = existing;
    void _wipedResult;
    this.#cloudApprovals.set(input.approvalId, {
      ...withoutResult,
      argsJson: "{}",
      resolvedAt: input.resolvedAt,
      status: input.status,
    });
    return true;
  }

  async invalidatePendingCloudConnectorApprovals(input: {
    readonly connectorId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly subscriptionId: string;
  }): Promise<number> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    let invalidated = 0;
    for (const [id, approval] of this.#cloudApprovals.entries()) {
      if (
        approval.subscriptionId === input.subscriptionId &&
        approval.ownerId === resolvedOwner &&
        approval.connectorId === input.connectorId &&
        approval.status === "pending"
      ) {
        const { resultJson: _wipedResult, ...withoutResult } = approval;
        void _wipedResult;
        this.#cloudApprovals.set(id, {
          ...withoutResult,
          argsJson: "{}",
          resolvedAt: input.resolvedAt,
          status: "denied",
        });
        invalidated += 1;
      }
    }
    return invalidated;
  }

  async purgeExpiredCloudConnectorApprovals(nowIso: string): Promise<number> {
    const nowMs = Date.parse(nowIso);
    let purged = 0;
    for (const [id, approval] of this.#cloudApprovals.entries()) {
      const expired = Date.parse(approval.expiresAt) <= nowMs;
      const hasPayload =
        approval.argsJson !== "{}" || approval.resultJson !== undefined;
      if (approval.status === "pending" && expired) {
        const { resultJson: _wipedResult, ...withoutResult } = approval;
        void _wipedResult;
        this.#cloudApprovals.set(id, {
          ...withoutResult,
          argsJson: "{}",
          resolvedAt: approval.resolvedAt ?? nowIso,
          status: "denied",
        });
        purged += 1;
      } else if (approval.status === "in_progress" && expired) {
        const { resultJson: _wipedResult, ...withoutResult } = approval;
        void _wipedResult;
        this.#cloudApprovals.set(id, {
          ...withoutResult,
          argsJson: "{}",
          resolvedAt: approval.resolvedAt ?? nowIso,
          status: "unknown_outcome",
        });
        purged += 1;
      } else if (
        approval.status !== "pending" &&
        approval.status !== "in_progress" &&
        hasPayload
      ) {
        const { resultJson: _wipedResult, ...withoutResult } = approval;
        void _wipedResult;
        this.#cloudApprovals.set(id, {
          ...withoutResult,
          argsJson: "{}",
        });
        purged += 1;
      }
    }
    return purged;
  }

  async updateCloudConnectorApproval(input: {
    readonly approvalId: string;
    readonly ownerId?: string;
    readonly resolvedAt: string;
    readonly resultJson?: string;
    readonly status: CloudConnectorApprovalStatusV1;
    readonly subscriptionId: string;
  }): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const existing = this.#cloudApprovals.get(input.approvalId);
    if (
      !existing ||
      existing.subscriptionId !== input.subscriptionId ||
      existing.ownerId !== resolvedOwner ||
      existing.status !== "pending"
    ) {
      return false;
    }
    const isTerminal =
      input.status !== "pending" && input.status !== "in_progress";
    const { resultJson: _wipedResult, ...withoutResult } = existing;
    void _wipedResult;
    this.#cloudApprovals.set(input.approvalId, {
      ...withoutResult,
      argsJson: isTerminal ? "{}" : existing.argsJson,
      resolvedAt: input.resolvedAt,
      ...(!isTerminal && input.resultJson !== undefined
        ? { resultJson: input.resultJson }
        : {}),
      status: input.status,
    });
    return true;
  }

  async upsertPushDevice(record: StoredPushDeviceV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    this.#pushDevices.set(
      this.#pushDeviceKey(record.subscriptionId, ownerId, record.deviceId),
      { ...record, ownerId },
    );
  }

  async getPushDevice(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<StoredPushDeviceV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#pushDevices.get(
      this.#pushDeviceKey(subscriptionId, resolvedOwner, deviceId),
    );
  }

  async listPushDevices(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredPushDeviceV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return [...this.#pushDevices.values()]
      .filter(
        (d) =>
          d.subscriptionId === subscriptionId && d.ownerId === resolvedOwner,
      )
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  async deletePushDevice(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<boolean> {
    if (ownerId !== undefined) {
      return this.#pushDevices.delete(
        this.#pushDeviceKey(subscriptionId, ownerId, deviceId),
      );
    }
    let deleted = false;
    for (const [key, dev] of [...this.#pushDevices.entries()]) {
      if (dev.subscriptionId === subscriptionId && dev.deviceId === deviceId) {
        this.#pushDevices.delete(key);
        deleted = true;
      }
    }
    return deleted;
  }

  async upsertCloudBriefing(record: StoredCloudBriefingV1): Promise<void> {
    const ownerId =
      record.ownerId || defaultSingleSeatOwnerId(record.subscriptionId);
    this.#cloudBriefings.set(
      this.#briefingKey(record.subscriptionId, ownerId, record.id),
      { ...record, claimOwner: null, claimUntilMs: null, ownerId },
    );
  }

  async getCloudBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<StoredCloudBriefingV1 | undefined> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#cloudBriefings.get(
      this.#briefingKey(subscriptionId, resolvedOwner, briefingId),
    );
  }

  async listCloudBriefings(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudBriefingV1[]> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return [...this.#cloudBriefings.values()]
      .filter(
        (b) =>
          b.subscriptionId === subscriptionId && b.ownerId === resolvedOwner,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async deleteCloudBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<boolean> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    return this.#cloudBriefings.delete(
      this.#briefingKey(subscriptionId, resolvedOwner, briefingId),
    );
  }

  async listDueCloudBriefings(
    nowIso: string,
    limit: number,
  ): Promise<readonly StoredCloudBriefingV1[]> {
    const nowMs = Date.parse(nowIso);
    return [...this.#cloudBriefings.values()]
      .filter(
        (b) =>
          b.enabled &&
          Date.parse(b.nextRunAt) <= nowMs &&
          (!b.claimUntilMs || b.claimUntilMs <= nowMs),
      )
      .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))
      .slice(0, Math.max(1, limit));
  }

  async listSubscriptionsWithPausedCloudBriefings(
    pausedReason: string,
    limit: number,
  ): Promise<readonly string[]> {
    const subs = new Set<string>();
    const maxCount = Math.max(1, limit);
    for (const b of this.#cloudBriefings.values()) {
      if (!b.enabled && b.pausedReason === pausedReason) {
        subs.add(b.subscriptionId);
        if (subs.size >= maxCount) break;
      }
    }
    return [...subs];
  }

  async resumePausedCloudBriefingsForSubscription(
    subscriptionId: string,
    nowIso: string,
  ): Promise<number> {
    const parsedNow = Date.parse(nowIso);
    const afterMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    let resumed = 0;
    for (const [key, b] of [...this.#cloudBriefings.entries()]) {
      if (
        b.subscriptionId === subscriptionId &&
        !b.enabled &&
        b.pausedReason === "subscription_inactive"
      ) {
        const nextRunAt = computeNextBriefingRunIso({
          afterMs,
          dayOfWeek: b.dayOfWeek,
          hourUtc: b.hourUtc,
          localHour: b.localHour,
          localMinute: b.localMinute,
          minuteUtc: b.minuteUtc,
          scheduleKind: b.scheduleKind,
          timezone: b.timezone,
        });
        const nextRunDate = new Date(nextRunAt);
        this.#cloudBriefings.set(key, {
          ...b,
          claimOwner: null,
          claimUntilMs: null,
          enabled: true,
          hourUtc: nextRunDate.getUTCHours(),
          minuteUtc: nextRunDate.getUTCMinutes(),
          nextRunAt,
          pausedReason: null,
          updatedAt: nowIso,
        });
        resumed += 1;
      }
    }
    return resumed;
  }

  async claimDueCloudBriefings(input: {
    readonly claimOwner: string;
    readonly claimUntilIso: string;
    readonly limit: number;
    readonly nowIso: string;
  }): Promise<readonly StoredCloudBriefingV1[]> {
    const nowMs = Date.parse(input.nowIso);
    const claimUntilMs = Date.parse(input.claimUntilIso);
    const candidates = [...this.#cloudBriefings.values()]
      .filter(
        (b) =>
          b.enabled &&
          Date.parse(b.nextRunAt) <= nowMs &&
          (!b.claimUntilMs || b.claimUntilMs <= nowMs),
      )
      .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))
      .slice(0, Math.max(1, input.limit));

    const claimed: StoredCloudBriefingV1[] = [];
    for (const item of candidates) {
      const updated: StoredCloudBriefingV1 = {
        ...item,
        claimOwner: input.claimOwner,
        claimUntilMs,
      };
      this.#cloudBriefings.set(
        this.#briefingKey(item.subscriptionId, item.ownerId, item.id),
        updated,
      );
      claimed.push(updated);
    }
    return claimed;
  }

  async pauseCloudBriefing(input: {
    readonly briefingId: string;
    readonly ownerId?: string;
    readonly pausedReason: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#briefingKey(
      input.subscriptionId,
      resolvedOwner,
      input.briefingId,
    );
    const existing = this.#cloudBriefings.get(key);
    if (!existing) return;
    this.#cloudBriefings.set(key, {
      ...existing,
      claimOwner: null,
      claimUntilMs: null,
      enabled: false,
      pausedReason: input.pausedReason,
      updatedAt: input.updatedAt,
    });
  }

  async updateCloudBriefingSchedule(input: {
    readonly briefingId: string;
    readonly claimOwner?: string;
    readonly lastRunAt: string;
    readonly nextRunAt: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const key = this.#briefingKey(
      input.subscriptionId,
      resolvedOwner,
      input.briefingId,
    );
    const existing = this.#cloudBriefings.get(key);
    if (!existing) return;
    if (
      input.claimOwner &&
      existing.claimOwner &&
      existing.claimOwner !== input.claimOwner
    ) {
      return;
    }
    this.#cloudBriefings.set(key, {
      ...existing,
      claimOwner: null,
      claimUntilMs: null,
      lastRunAt: input.lastRunAt,
      nextRunAt: input.nextRunAt,
      updatedAt: input.updatedAt,
    });
  }

  async createCloudBriefingRun(run: StoredCloudBriefingRunV1): Promise<void> {
    const ownerId = run.ownerId || defaultSingleSeatOwnerId(run.subscriptionId);
    this.#cloudBriefingRuns.push({ ...run, ownerId });
  }

  async listCloudBriefingRuns(input: {
    readonly briefingId?: string;
    readonly limit: number;
    readonly nowIso: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<readonly StoredCloudBriefingRunV1[]> {
    const resolvedOwner = this.#resolveOwner(
      input.subscriptionId,
      input.ownerId,
    );
    const nowMs = Date.parse(input.nowIso);
    const indexed = this.#cloudBriefingRuns
      .map((run, idx) => ({ idx, run }))
      .filter(
        ({ run }) =>
          run.subscriptionId === input.subscriptionId &&
          run.ownerId === resolvedOwner &&
          Date.parse(run.expiresAt) > nowMs &&
          (!input.briefingId || run.briefingId === input.briefingId),
      )
      .sort((a, b) => {
        const dt = Date.parse(b.run.createdAt) - Date.parse(a.run.createdAt);
        return dt !== 0 ? dt : b.idx - a.idx;
      });
    return indexed.slice(0, Math.max(1, input.limit)).map((e) => e.run);
  }

  async deleteCloudBriefingRunsForBriefing(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<number> {
    const resolvedOwner = this.#resolveOwner(subscriptionId, ownerId);
    let deleted = 0;
    for (let i = this.#cloudBriefingRuns.length - 1; i >= 0; i -= 1) {
      const row = this.#cloudBriefingRuns[i];
      if (
        row &&
        row.subscriptionId === subscriptionId &&
        row.ownerId === resolvedOwner &&
        row.briefingId === briefingId
      ) {
        this.#cloudBriefingRuns.splice(i, 1);
        deleted += 1;
      }
    }
    return deleted;
  }

  async purgeExpiredCloudBriefingRuns(nowIso: string): Promise<number> {
    const nowMs = Date.parse(nowIso);
    let purged = 0;
    for (let i = this.#cloudBriefingRuns.length - 1; i >= 0; i -= 1) {
      const row = this.#cloudBriefingRuns[i];
      if (row && Date.parse(row.expiresAt) <= nowMs) {
        this.#cloudBriefingRuns.splice(i, 1);
        purged += 1;
      }
    }
    return purged;
  }
}
