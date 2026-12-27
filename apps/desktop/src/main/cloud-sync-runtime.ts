import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import type * as CloudSyncModule from "@teyrin/cloud-sync" with {
  "resolution-mode": "import",
};

import type {
  CloudSyncApplyConversationResultV1,
  CloudSyncConversationRecordV1,
} from "./founder-runtime-executions.js";
import { writePrivateFile } from "./private-files.js";
import type { SkillRecordV1, SkillSaveInputV1 } from "./skills-studio.js";

/**
 * End-to-end encrypted multi-computer Cloud Sync & Cloud Backups runtime.
 *
 * Security invariants:
 * - Recovery key and sync cursor live ONLY in the main process, encrypted with
 *   OS safeStorage (`<userData>/secure/cloud-sync.enc`).
 * - Incognito/private-vault chats, API keys/OAuth tokens, local folder paths,
 *   and `always_allow` permissions NEVER leave this computer.
 * - Conflicting offline edits between computers are preserved as labelled sync
 *   copies instead of silently overwriting local messages.
 */
export const SYNC_CHANNEL_FILE = join("dist", "main", "sync-channel.json");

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
  ): CloudSyncApplyConversationResultV1;
  applyProject(record: CloudSyncProjectRecordV1): {
    readonly changed: boolean;
    readonly localProjectId: string;
  };
  applySkill(record: CloudSyncSkillRecordV1): Promise<{
    readonly changed: boolean;
  }>;
  exportConversations(
    projectIds: readonly string[],
  ): readonly CloudSyncConversationRecordV1[];
  exportProjects(): readonly CloudSyncProjectRecordV1[];
  exportSkills(): Promise<readonly CloudSyncSkillRecordV1[]>;
  onDataChanged?(): void;
}

export interface CloudSyncPaidLicenceV1 {
  readonly deviceId: string;
  readonly planId: "business" | "cloud_sync" | "pro" | "professional";
  readonly planName: string;
  readonly state: "active" | "grace";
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
  readonly getPaidLicence: () => Promise<CloudSyncPaidLicenceV1 | undefined>;
  readonly now?: () => number;
  readonly platform?: "linux" | "macos" | "windows";
}

export interface CloudSyncSkippedItemV1 {
  readonly id: string;
  readonly reason: string;
}

export interface CloudSyncStatusViewV1 {
  readonly available: boolean;
  readonly cursor: number;
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly enabled: boolean;
  readonly hasPaidPlan: boolean;
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly localCounts: {
    readonly conversations: number;
    readonly projects: number;
    readonly skills: number;
  };
  readonly planId?: CloudSyncPaidLicenceV1["planId"];
  readonly planName?: string;
  readonly schemaVersion: 1;
  readonly serviceUrl?: string;
  readonly skippedItems: readonly CloudSyncSkippedItemV1[];
  readonly syncing: boolean;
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
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly projectIdMap: Record<string, string>;
  readonly pushedDigests: Record<string, string>;
  readonly recordRevisions: Record<string, number>;
  readonly recoveryKey?: string;
  readonly schemaVersion: 1;
  readonly skippedItems?: readonly CloudSyncSkippedItemV1[];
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

function digestPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function normalizeRecoveryKey(raw: string): string {
  const clean = raw.trim().toUpperCase().replace(/\s+/gu, "");
  if (clean.length < 16 || clean.length > 128) {
    throw new Error(
      "Enter the full Cloud Sync recovery key (e.g. XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX).",
    );
  }
  return clean;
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
      this.#requireChannel();
      await this.#requirePaidLicence();
      const recoveryKey = this.#cloudSync.generateSyncRecoveryKey();
      const initial: CloudSyncSavedV1 = {
        cursor: 0,
        enabled: true,
        projectIdMap: {},
        pushedDigests: {},
        recordRevisions: {},
        recoveryKey,
        schemaVersion: 1,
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
      this.#requireChannel();
      await this.#requirePaidLicence();
      const recoveryKey = normalizeRecoveryKey(rawRecoveryKey);
      // Validate key derivation before saving.
      this.#cloudSync.deriveSyncKeys(recoveryKey);
      const initial: CloudSyncSavedV1 = {
        cursor: 0,
        enabled: true,
        projectIdMap: {},
        pushedDigests: {},
        recordRevisions: {},
        recoveryKey,
        schemaVersion: 1,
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
      const { client } = await this.#makeClient(saved);
      const records = await this.#collectAllLocalRecords(saved.recordRevisions);
      const cleanLabel =
        label?.trim().slice(0, 100) ||
        `Backup ${new Date(this.#now()).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      return client.createSnapshot(cleanLabel, records);
    });
  }

  public listBackups(): Promise<
    readonly CloudSyncModule.SyncSnapshotSummaryV1[]
  > {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const { client } = await this.#makeClient(saved);
      return client.listSnapshots();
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
      const projectIdMap = { ...saved.projectIdMap };
      const applied = await this.#applyRecords(records, projectIdMap);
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

  public deleteAllCloudData(): Promise<CloudSyncStatusViewV1> {
    return this.#inTurn(async () => {
      const saved = await this.#load();
      const { client } = await this.#makeClient(saved);
      await client.deleteAllSyncedData();
      const cleared = this.#emptySaved();
      await this.#save(cleared);
      return this.#buildStatus(cleared);
    });
  }

  async #syncUnlocked(saved: CloudSyncSavedV1): Promise<CloudSyncRunResultV1> {
    this.#syncing = true;
    try {
      const { client } = await this.#makeClient(saved);
      const projectIdMap = { ...saved.projectIdMap };
      const pushedDigests = { ...saved.pushedDigests };
      const recordRevisions = { ...saved.recordRevisions };

      // 1. Pull remote encrypted updates since our last cursor.
      const pullRes = await client.pull(saved.cursor);
      const applied = await this.#applyRecords(pullRes.records, projectIdMap);

      // Record digests of pulled records so we do not immediately bounce unchanged data back.
      for (const rec of pullRes.records) {
        const key = `${rec.kind}:${rec.id}`;
        pushedDigests[key] = digestPayload(rec.payload);
        recordRevisions[key] = Math.max(
          recordRevisions[key] ?? 0,
          rec.revision,
        );
      }

      // 2. Collect local records and push only new or modified items.
      const localRecords = await this.#collectAllLocalRecords(recordRevisions);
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
      }

      const nextCursor = Math.max(
        saved.cursor,
        pullRes.nextCursor,
        pushRes.cursor,
      );
      const skippedItems = (pushRes.skipped ?? []).slice(0, 50);
      const nextSaved: CloudSyncSavedV1 = {
        cursor: nextCursor,
        enabled: true,
        lastSyncedAt: new Date(this.#now()).toISOString(),
        projectIdMap,
        pushedDigests,
        recordRevisions,
        ...(saved.recoveryKey ? { recoveryKey: saved.recoveryKey } : {}),
        schemaVersion: 1,
        ...(skippedItems.length > 0 ? { skippedItems } : {}),
      };
      await this.#save(nextSaved);

      if (applied.dataChanged) {
        this.#options.dataBridge.onDataChanged?.();
      }

      const status = await this.#buildStatus(nextSaved);
      return {
        conflicts: applied.conflicts,
        pulled: applied.conversations + applied.projects + applied.skills,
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

  async #applyRecords(
    records: readonly CloudSyncModule.SyncPlaintextRecordV1[],
    projectIdMap: Record<string, string>,
  ): Promise<{
    readonly conflicts: number;
    readonly conversations: number;
    readonly dataChanged: boolean;
    readonly projects: number;
    readonly skills: number;
  }> {
    let projectsApplied = 0;
    let conversationsApplied = 0;
    let skillsApplied = 0;
    let conflicts = 0;
    let dataChanged = false;

    // 1. Projects first so synced conversations resolve into the right local project.
    for (const rec of records) {
      if (rec.kind !== "project") continue;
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
      if (result.changed) {
        projectsApplied += 1;
        dataChanged = true;
      }
    }

    // 2. Conversations (with conflict-copy preservation).
    for (const rec of records) {
      if (rec.kind !== "conversation_delta") continue;
      const p = rec.payload;
      const rawMessages = Array.isArray(p["messages"]) ? p["messages"] : [];
      const messages: { content: string; role: "assistant" | "user" }[] = [];
      for (const m of rawMessages) {
        if (!m || typeof m !== "object") continue;
        const entry = m as Record<string, unknown>;
        if (
          (entry["role"] === "user" || entry["role"] === "assistant") &&
          typeof entry["content"] === "string"
        ) {
          messages.push({ content: entry["content"], role: entry["role"] });
        }
      }
      if (messages.length === 0) continue;
      const remoteProjectId =
        typeof p["projectId"] === "string" ? p["projectId"] : null;
      const mappedProjectId =
        remoteProjectId && projectIdMap[remoteProjectId]
          ? projectIdMap[remoteProjectId]
          : remoteProjectId;
      const convResult = this.#options.dataBridge.applyConversation({
        archived: p["archived"] === true,
        id: rec.id,
        messages,
        pinned: p["pinned"] === true,
        projectId: mappedProjectId,
        title:
          typeof p["title"] === "string" && p["title"].trim()
            ? p["title"].trim()
            : "Synced chat",
        updatedAt: rec.updatedAt,
      });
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
    }

    // 3. Owner custom / customised skills (never untrusted repo skills).
    for (const rec of records) {
      if (rec.kind !== "skill") continue;
      const p = rec.payload;
      const name = typeof p["name"] === "string" ? p["name"].trim() : "";
      const body = typeof p["body"] === "string" ? p["body"] : "";
      if (!name || !body.trim()) continue;
      const skillResult = await this.#options.dataBridge.applySkill({
        body,
        category: typeof p["category"] === "string" ? p["category"] : "Custom",
        description:
          typeof p["description"] === "string" ? p["description"] : "",
        enabled: p["enabled"] !== false,
        inputs: Array.isArray(p["inputs"])
          ? (p["inputs"] as SkillRecordV1["inputs"])
          : [],
        ...(p["mode"] === "ask" || p["mode"] === "build" || p["mode"] === "plan"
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
    }

    return {
      conflicts,
      conversations: conversationsApplied,
      dataChanged,
      projects: projectsApplied,
      skills: skillsApplied,
    };
  }

  async #collectAllLocalRecords(
    revisions: Readonly<Record<string, number>>,
  ): Promise<readonly CloudSyncModule.SyncPlaintextRecordV1[]> {
    const out: CloudSyncModule.SyncPlaintextRecordV1[] = [];
    const projects = this.#options.dataBridge.exportProjects();
    const projectIds = projects.map((p) => p.id);

    for (const project of projects) {
      out.push({
        id: project.id,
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
        revision: Math.max(1, revisions[`project:${project.id}`] ?? 1),
        updatedAt: project.updatedAt,
      });
    }

    const conversations =
      this.#options.dataBridge.exportConversations(projectIds);
    for (const conv of conversations) {
      out.push({
        id: conv.id,
        kind: "conversation_delta",
        payload: {
          archived: conv.archived,
          messages: conv.messages,
          pinned: conv.pinned,
          projectId: conv.projectId,
          title: conv.title,
        },
        revision: Math.max(1, revisions[`conversation_delta:${conv.id}`] ?? 1),
        updatedAt: conv.updatedAt,
      });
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

    return out;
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
    let projectCount = 0;
    let conversationCount = 0;
    let skillCount = 0;
    try {
      const projects = this.#options.dataBridge.exportProjects();
      projectCount = projects.length;
      conversationCount = this.#options.dataBridge.exportConversations(
        projects.map((p) => p.id),
      ).length;
      skillCount = (await this.#options.dataBridge.exportSkills()).length;
    } catch {
      // Non-fatal if runtime is still starting up.
    }
    return {
      available: this.#options.channel !== undefined,
      cursor: saved.cursor,
      ...(paid ? { deviceId: paid.deviceId } : {}),
      deviceName: this.#deviceName,
      enabled: saved.enabled && Boolean(saved.recoveryKey),
      hasPaidPlan: paid !== undefined,
      ...(saved.lastError ? { lastError: saved.lastError } : {}),
      ...(saved.lastSyncedAt ? { lastSyncedAt: saved.lastSyncedAt } : {}),
      localCounts: {
        conversations: conversationCount,
        projects: projectCount,
        skills: skillCount,
      },
      ...(paid ? { planId: paid.planId, planName: paid.planName } : {}),
      schemaVersion: 1,
      ...(this.#options.channel
        ? { serviceUrl: this.#options.channel.serviceUrl }
        : {}),
      skippedItems: saved.skippedItems ?? [],
      syncing: this.#syncing,
    };
  }

  #emptySaved(): CloudSyncSavedV1 {
    return {
      cursor: 0,
      enabled: false,
      projectIdMap: {},
      pushedDigests: {},
      recordRevisions: {},
      schemaVersion: 1,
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
        ...(typeof parsed["lastError"] === "string"
          ? { lastError: parsed["lastError"] }
          : {}),
        ...(typeof parsed["lastSyncedAt"] === "string"
          ? { lastSyncedAt: parsed["lastSyncedAt"] }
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
