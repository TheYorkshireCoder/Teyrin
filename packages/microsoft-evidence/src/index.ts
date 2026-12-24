import { createHash } from "node:crypto";

import {
  MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION,
  WORKSPACE_CONTRACT_VERSION,
  assertMicrosoftEvidenceStateV3,
  type ConnectorSyncCursor,
  type ConnectorSyncPage,
  type MicrosoftRootDescriptor,
  type MicrosoftSharePointSiteDescriptor,
  type MicrosoftSourceRecord,
  type SourceCitation,
  type WorkspaceScope,
} from "@teyrin/contracts";
import { stableJson, type LocalStateStore } from "@teyrin/local-state";
import {
  validateGraphUrl,
  type MicrosoftConnector,
} from "@teyrin/microsoft-connector";
import { WorkspaceSourceIndex } from "@teyrin/workspace";

const MAX_QUERY_LENGTH = 256;
const MAX_RESULTS = 20;
const MAX_ROOTS = 64;
const MAX_SYNC_PAGES = 10;
const MAX_DURABLE_RECORDS = 10_000;

export const MICROSOFT_EVIDENCE_STATE_VERSION = 3 as const;
export const MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE = "microsoft_evidence_v3";
export const MICROSOFT_EVIDENCE_LOCAL_STATE_RESOURCE = "evidence";

type EvidenceConnector = Pick<
  MicrosoftConnector,
  | "listRoots"
  | "listSharePointDrives"
  | "searchFiles"
  | "searchMail"
  | "searchSharePointSites"
  | "syncDrivePage"
  | "syncMailPage"
> &
  Partial<Pick<MicrosoftConnector, "readSource" | "resolveSharePointSite">>;

export interface MicrosoftEvidenceLocatorV1 {
  readonly checksum: string;
  readonly displayLocator: string;
  readonly sourceId: string;
  readonly versionId: string;
}

export interface MicrosoftEvidenceRootState {
  readonly cursor?: ConnectorSyncCursor;
  readonly descriptor: MicrosoftRootDescriptor;
  readonly lastSyncedAt?: string;
  readonly selected: boolean;
}

export interface MicrosoftEvidenceState {
  readonly baselines: readonly MicrosoftEvidenceBaseline[];
  readonly records: readonly MicrosoftSourceRecord[];
  readonly roots: readonly MicrosoftEvidenceRootState[];
  readonly tombstones: readonly MicrosoftEvidenceTombstone[];
  readonly version: typeof MICROSOFT_EVIDENCE_STATE_VERSION;
}

/** A tombstone prevents deleted or revoked provider objects from reappearing after restart. */
export interface MicrosoftEvidenceTombstone {
  readonly connectionId: string;
  readonly providerObjectId: string;
  readonly rootProviderObjectId: string;
  readonly tombstonedAt: string;
}

/** A baseline ties one root cursor to exactly the records persisted with it. */
export interface MicrosoftEvidenceBaseline {
  readonly recordCount: number;
  readonly recordsHash: string;
  readonly rootKey: string;
  readonly syncedAt: string;
}

export interface MicrosoftEvidenceRootView {
  readonly connectionId: string;
  readonly kind: MicrosoftRootDescriptor["kind"];
  readonly lastSyncedAt?: string;
  readonly name: string;
  readonly providerObjectId: string;
  readonly rootId: string;
  readonly providerParentObjectId?: string;
  readonly selected: boolean;
}

export interface MicrosoftSharePointSiteView {
  readonly deepLink?: string;
  readonly name: string;
  readonly providerObjectId: string;
}

export interface MicrosoftEvidenceView {
  readonly roots: readonly MicrosoftEvidenceRootView[];
}

export interface MicrosoftEvidenceResult {
  readonly classification: MicrosoftSourceRecord["classification"];
  readonly citation: SourceCitation;
  readonly snippet: string;
  readonly rootId: string;
  readonly sourceType: MicrosoftSourceRecord["sourceType"];
  readonly title: string;
}

export interface MicrosoftSyncSummary {
  readonly changed: number;
  readonly deleted: number;
  readonly hasMore: boolean;
  readonly rootsProcessed: number;
}

export class MicrosoftEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MicrosoftEvidenceError";
  }
}

/**
 * The evidence snapshot is one encrypted SQLite row per committed generation.
 * Recovery deliberately considers only the newest row: falling back to an old
 * cursor after a torn/corrupt latest generation could resurrect revoked data.
 */
export class MicrosoftEvidenceLocalStateRepository {
  readonly #resourceId: string;
  readonly #scope: WorkspaceScope;
  readonly #store: LocalStateStore;

  constructor(options: {
    readonly resourceId?: string;
    readonly scope: WorkspaceScope;
    readonly store: LocalStateStore;
  }) {
    this.#scope = validatedScope(options.scope);
    this.#store = options.store;
    this.#resourceId =
      options.resourceId ?? MICROSOFT_EVIDENCE_LOCAL_STATE_RESOURCE;
  }

  load(): MicrosoftEvidenceState | undefined {
    const latest = this.#store.latestHistory<unknown>(
      MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE,
      this.#scope,
      this.#resourceId,
    );
    if (!latest) return undefined;
    try {
      return validateEvidenceState(latest.payload, this.#scope);
    } catch {
      return recoverEvidenceState(latest.payload, this.#scope);
    }
  }

  save(state: MicrosoftEvidenceState): void {
    const canonical = validateEvidenceState(state, this.#scope);
    this.#store.transaction((transaction) => {
      const previous = transaction.latestHistory<unknown>(
        MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE,
        this.#scope,
        this.#resourceId,
      );
      transaction.write({
        payload: canonical,
        resourceId: this.#resourceId,
        scope: this.#scope,
        sequence: (previous?.sequence ?? 0) + 1,
        table: MICROSOFT_EVIDENCE_LOCAL_STATE_TABLE,
      });
    });
  }
}

export class MicrosoftEvidenceWorkspace {
  readonly #connector: EvidenceConnector;
  readonly #localState?: MicrosoftEvidenceLocalStateRepository;
  readonly #persist: (state: MicrosoftEvidenceState) => Promise<void>;
  readonly #records = new Map<string, MicrosoftSourceRecord>();
  readonly #scope: WorkspaceScope;
  readonly #siteSearches = new Map<
    string,
    readonly MicrosoftSharePointSiteDescriptor[]
  >();
  #index = new WorkspaceSourceIndex();
  #operationTail: Promise<void> = Promise.resolve();
  #roots: MicrosoftEvidenceRootState[];
  #tombstones = new Map<string, MicrosoftEvidenceTombstone>();

  constructor(options: {
    readonly connector: EvidenceConnector;
    /** Legacy encrypted state may be supplied during one-way v3 migration. */
    readonly initialState?: unknown;
    readonly localState?: MicrosoftEvidenceLocalStateRepository;
    readonly persist?: (state: MicrosoftEvidenceState) => Promise<void>;
    readonly scope: WorkspaceScope;
  }) {
    if (options.localState && options.persist) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence requires one canonical persistence authority.",
      );
    }
    this.#connector = options.connector;
    this.#persist = options.persist ?? (async () => undefined);
    this.#scope = validatedScope(options.scope);
    this.#localState = options.localState;
    const restored = this.#localState?.load() ?? options.initialState;
    const state = validateEvidenceState(
      restored ?? emptyEvidenceState(),
      this.#scope,
    );
    this.#roots = state.roots.map(cloneRootState);
    this.#replaceRecords(
      new Map(
        state.records.map((record) => [
          recordKey(record.connectionId, record.providerObjectId),
          record,
        ]),
      ),
    );
    this.#replaceTombstones(state.tombstones);
    this.#rebuildIndex();
  }

  snapshot(): MicrosoftEvidenceState {
    return {
      baselines: this.#baselines(),
      records: [...this.#records.values()].map(cloneRecord),
      roots: this.#roots.map(cloneRootState),
      tombstones: [...this.#tombstones.values()].map(cloneTombstone),
      version: MICROSOFT_EVIDENCE_STATE_VERSION,
    };
  }

  view(connectionId?: string): MicrosoftEvidenceView {
    if (connectionId !== undefined) assertConnectionId(connectionId);
    return {
      roots: this.#roots
        .filter(
          ({ descriptor }) =>
            connectionId === undefined ||
            descriptor.connectionId === connectionId,
        )
        .map(({ descriptor, lastSyncedAt, selected }) => ({
          connectionId: descriptor.connectionId,
          kind: descriptor.kind,
          ...(lastSyncedAt ? { lastSyncedAt } : {}),
          name: descriptor.name,
          providerObjectId: descriptor.providerObjectId,
          ...(descriptor.providerParentObjectId
            ? {
                providerParentObjectId: descriptor.providerParentObjectId,
              }
            : {}),
          rootId: rootId(descriptor),
          selected,
        }))
        .sort(
          (left, right) =>
            left.kind.localeCompare(right.kind) ||
            left.name.localeCompare(right.name),
        ),
    };
  }

  sourceDeepLink(input: {
    readonly connectionId: string;
    readonly sourceId: string;
  }): string {
    assertConnectionId(input.connectionId);
    if (!/^src_ms_[a-f0-9]{24}$/.test(input.sourceId)) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence source identifier is invalid.",
      );
    }
    const source = this.#index.getSource(this.#scope, input.sourceId);
    if (
      source.connectionId !== input.connectionId ||
      source.permissionSnapshot.status !== "active" ||
      source.deletedAt ||
      !source.deepLink
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence source link is not available.",
      );
    }
    const root = this.#roots.find(
      ({ descriptor }) =>
        descriptor.connectionId === input.connectionId &&
        rootId(descriptor) === source.rootId,
    )?.descriptor;
    if (!root) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence source root is not available.",
      );
    }
    return boundSourceDeepLink(root, source.deepLink);
  }

  async refreshRoots(connectionId: string): Promise<MicrosoftEvidenceView> {
    return this.#exclusive(() => this.#refreshRoots(connectionId));
  }

  async #refreshRoots(connectionId: string): Promise<MicrosoftEvidenceView> {
    assertConnectionId(connectionId);
    const discovered = await this.#connector.listRoots(
      this.#scope,
      connectionId,
    );
    if (discovered.length > MAX_ROOTS) {
      throw new MicrosoftEvidenceError(
        "Microsoft returned too many source roots.",
      );
    }
    for (const descriptor of discovered) {
      assertDescriptor(descriptor, this.#scope, connectionId);
      if (descriptor.kind === "microsoft_sharepoint") {
        throw new MicrosoftEvidenceError(
          "SharePoint roots require explicit site-to-drive discovery.",
        );
      }
    }
    if (
      new Set(discovered.map((descriptor) => rootKey(descriptor))).size !==
      discovered.length
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft returned duplicate source roots.",
      );
    }
    const retainedSharePointCount = this.#roots.filter(
      ({ descriptor }) =>
        descriptor.connectionId === connectionId &&
        descriptor.kind === "microsoft_sharepoint",
    ).length;
    if (discovered.length + retainedSharePointCount > MAX_ROOTS) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence has too many source roots.",
      );
    }
    await this.#commit(() => {
      const retained = this.#roots.filter(
        ({ descriptor }) =>
          descriptor.connectionId !== connectionId ||
          descriptor.kind === "microsoft_sharepoint",
      );
      const previous = new Map(
        this.#roots
          .filter(({ descriptor }) => descriptor.connectionId === connectionId)
          .map((root) => [rootKey(root.descriptor), root]),
      );
      const next = discovered.map((descriptor) => {
        const restored = previous.get(rootKey(descriptor));
        return restored
          ? {
              ...cloneRootState(restored),
              descriptor: cloneDescriptor(descriptor),
            }
          : { descriptor: cloneDescriptor(descriptor), selected: false };
      });
      this.#roots = [...retained, ...next];
      if (
        new Set(this.#roots.map(({ descriptor }) => rootKey(descriptor)))
          .size !== this.#roots.length
      ) {
        throw new MicrosoftEvidenceError(
          "Microsoft evidence roots contain duplicates.",
        );
      }
      const available = new Set(
        [...retained, ...next].map(({ descriptor }) => rootKey(descriptor)),
      );
      for (const [key, record] of this.#records) {
        if (
          record.connectionId === connectionId &&
          !available.has(recordRootKey(record))
        ) {
          this.#records.delete(key);
        }
      }
      this.#removeUnavailableTombstones(connectionId, available);
    });
    return this.view(connectionId);
  }

  async searchSharePointSites(
    connectionId: string,
    query: string,
  ): Promise<readonly MicrosoftSharePointSiteView[]> {
    return this.#exclusive(async () => {
      assertConnectionId(connectionId);
      const bounded = boundedQuery(query);
      const sites = /^https:\/\//i.test(bounded)
        ? [
            await requireExactSiteResolver(
              this.#connector,
              this.#scope,
              connectionId,
              bounded,
            ),
          ]
        : await this.#connector.searchSharePointSites(
            this.#scope,
            connectionId,
            bounded,
          );
      if (sites.length > MAX_ROOTS) {
        throw new MicrosoftEvidenceError(
          "Microsoft returned too many SharePoint sites.",
        );
      }
      for (const site of sites) {
        assertSiteDescriptor(site, this.#scope, connectionId);
      }
      if (
        new Set(sites.map(({ providerObjectId }) => providerObjectId)).size !==
        sites.length
      ) {
        throw new MicrosoftEvidenceError(
          "Microsoft returned duplicate SharePoint sites.",
        );
      }
      const retained = sites.map(cloneSiteDescriptor);
      this.#siteSearches.set(connectionId, retained);
      return retained.map(({ deepLink, name, providerObjectId }) => ({
        ...(deepLink ? { deepLink } : {}),
        name,
        providerObjectId,
      }));
    });
  }

  async discoverSharePointDrives(input: {
    readonly connectionId: string;
    readonly siteProviderObjectId: string;
  }): Promise<MicrosoftEvidenceView> {
    return this.#exclusive(async () => {
      assertConnectionId(input.connectionId);
      assertProviderId(input.siteProviderObjectId);
      const site = this.#siteSearches
        .get(input.connectionId)
        ?.find(
          ({ providerObjectId }) =>
            providerObjectId === input.siteProviderObjectId,
        );
      if (!site) {
        throw new MicrosoftEvidenceError(
          "Search for and explicitly choose a SharePoint site before discovering its drives.",
        );
      }
      const drives = await this.#connector.listSharePointDrives(
        this.#scope,
        input.connectionId,
        site.providerObjectId,
      );
      if (drives.length > MAX_ROOTS) {
        throw new MicrosoftEvidenceError(
          "Microsoft returned too many SharePoint drives.",
        );
      }
      for (const descriptor of drives) {
        assertDescriptor(descriptor, this.#scope, input.connectionId);
        if (
          descriptor.kind !== "microsoft_sharepoint" ||
          descriptor.providerParentObjectId !== site.providerObjectId
        ) {
          throw new MicrosoftEvidenceError(
            "Microsoft SharePoint drive escaped the explicitly selected site.",
          );
        }
      }
      if (
        new Set(drives.map((descriptor) => rootKey(descriptor))).size !==
        drives.length
      ) {
        throw new MicrosoftEvidenceError(
          "Microsoft returned duplicate SharePoint drives.",
        );
      }
      await this.#commit(() => {
        const replaced = this.#roots.filter(
          ({ descriptor }) =>
            descriptor.connectionId === input.connectionId &&
            descriptor.kind === "microsoft_sharepoint" &&
            descriptor.providerParentObjectId === site.providerObjectId,
        );
        const previous = new Map(
          replaced.map((root) => [rootKey(root.descriptor), root]),
        );
        const retained = this.#roots.filter(
          ({ descriptor }) =>
            !(
              descriptor.connectionId === input.connectionId &&
              descriptor.kind === "microsoft_sharepoint" &&
              descriptor.providerParentObjectId === site.providerObjectId
            ),
        );
        const discovered = drives.map((descriptor) => {
          const restored = previous.get(rootKey(descriptor));
          return restored
            ? {
                ...cloneRootState(restored),
                descriptor: cloneDescriptor(descriptor),
              }
            : { descriptor: cloneDescriptor(descriptor), selected: false };
        });
        if (retained.length + discovered.length > MAX_ROOTS) {
          throw new MicrosoftEvidenceError(
            "Microsoft evidence has too many source roots.",
          );
        }
        this.#roots = [...retained, ...discovered];
        if (
          new Set(this.#roots.map(({ descriptor }) => rootKey(descriptor)))
            .size !== this.#roots.length
        ) {
          throw new MicrosoftEvidenceError(
            "Microsoft evidence roots contain duplicates.",
          );
        }
        const available = new Set(
          discovered.map(({ descriptor }) => rootKey(descriptor)),
        );
        for (const [key, record] of this.#records) {
          if (
            record.connectionId === input.connectionId &&
            replaced.some(
              ({ descriptor }) =>
                descriptor.providerObjectId === record.rootProviderObjectId,
            ) &&
            !available.has(recordRootKey(record))
          ) {
            this.#records.delete(key);
          }
        }
        this.#removeUnavailableTombstones(input.connectionId, available);
      });
      return this.view(input.connectionId);
    });
  }

  async setRootSelected(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly selected: boolean;
  }): Promise<MicrosoftEvidenceView> {
    return this.#exclusive(() => this.#setRootSelected(input));
  }

  async #setRootSelected(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly selected: boolean;
  }): Promise<MicrosoftEvidenceView> {
    assertConnectionId(input.connectionId);
    assertProviderId(input.providerObjectId);
    if (typeof input.selected !== "boolean") {
      throw new TypeError("Microsoft source selection is invalid.");
    }
    await this.#commit(() => {
      const index = this.#rootIndex(input.connectionId, input.providerObjectId);
      const current = this.#roots[index]!;
      this.#roots[index] = input.selected
        ? { ...current, selected: true }
        : { descriptor: current.descriptor, selected: false };
      if (!input.selected) {
        this.#purgeRootEvidence(input.connectionId, input.providerObjectId);
      }
    });
    return this.view(input.connectionId);
  }

  async removeConnection(connectionId: string): Promise<void> {
    return this.#exclusive(() => this.#removeConnection(connectionId));
  }

  async #removeConnection(connectionId: string): Promise<void> {
    assertConnectionId(connectionId);
    await this.#commit(() => {
      this.#roots = this.#roots.filter(
        ({ descriptor }) => descriptor.connectionId !== connectionId,
      );
      for (const [key, record] of this.#records) {
        if (record.connectionId === connectionId) this.#records.delete(key);
      }
      for (const [key, tombstone] of this.#tombstones) {
        if (tombstone.connectionId === connectionId)
          this.#tombstones.delete(key);
      }
    });
    this.#siteSearches.delete(connectionId);
  }

  async search(input: {
    readonly connectionId: string;
    readonly limit: number;
    readonly query: string;
  }): Promise<readonly MicrosoftEvidenceResult[]> {
    return this.#exclusive(() => this.#search(input));
  }

  async revalidateCitation(
    locator: MicrosoftEvidenceLocatorV1,
  ): Promise<MicrosoftEvidenceResult | undefined> {
    return this.#exclusive(async () => {
      if (!this.#connector.readSource) return undefined;
      const stored = [...this.#records.values()].find(
        (candidate) => sourceId(candidate) === locator.sourceId,
      );
      if (!stored || stored.deletedAt) return undefined;
      const root = this.#roots.find(
        (candidate) =>
          candidate.selected &&
          candidate.descriptor.connectionId === stored.connectionId &&
          candidate.descriptor.providerObjectId === stored.rootProviderObjectId,
      );
      if (!root) return undefined;
      let refreshed: MicrosoftSourceRecord;
      try {
        refreshed = await this.#connector.readSource({
          connectionId: stored.connectionId,
          providerObjectId: stored.providerObjectId,
          ...(stored.providerParentId
            ? { providerParentId: stored.providerParentId }
            : {}),
          rootProviderObjectId: stored.rootProviderObjectId,
          scope: this.#scope,
          sourceType: stored.sourceType,
        });
      } catch {
        return undefined;
      }
      await this.#commit(() => this.#storeRecord(refreshed, root.descriptor));
      const current = this.#index.getSource(this.#scope, locator.sourceId);
      const expectedPrefix = `microsoft://${current.rootId}/${current.relativePath}#`;
      if (
        sourceId(refreshed) !== locator.sourceId ||
        current.versionId !== locator.versionId ||
        current.checksum !== locator.checksum ||
        current.permissionSnapshot.status !== "active" ||
        current.deletedAt ||
        !locator.displayLocator.startsWith(expectedPrefix)
      ) {
        return undefined;
      }
      return {
        classification: current.classification,
        citation: {
          classification: current.classification,
          checksum: current.checksum,
          ...(current.deepLink ? { deepLink: current.deepLink } : {}),
          locator: locator.displayLocator,
          permissionCapturedAt: current.permissionSnapshot.capturedAt,
          ...(current.permissionSnapshot.lineage
            ? { permissionLineage: current.permissionSnapshot.lineage }
            : {}),
          permissionStatus: "active",
          sourceId: locator.sourceId,
          title: current.title,
          versionId: current.versionId,
        },
        snippet: refreshed.content,
        rootId: current.rootId,
        sourceType: refreshed.sourceType,
        title: current.title,
      };
    });
  }

  async #search(input: {
    readonly connectionId: string;
    readonly limit: number;
    readonly query: string;
  }): Promise<readonly MicrosoftEvidenceResult[]> {
    assertConnectionId(input.connectionId);
    const query = boundedQuery(input.query);
    const limit = boundedLimit(input.limit);
    const roots = this.#selectedRoots(input.connectionId);
    const before = new Map(this.#records);
    const beforeTombstones = [...this.#tombstones.values()];
    const currentlyAuthorisedSourceIds = new Set<string>();
    try {
      for (const { descriptor } of roots) {
        let records: readonly MicrosoftSourceRecord[];
        if (descriptor.kind === "microsoft_outlook") {
          records = await this.#connector.searchMail({
            connectionId: input.connectionId,
            limit,
            query,
            rootProviderObjectId: descriptor.providerObjectId,
            scope: this.#scope,
          });
        } else {
          records = await this.#connector.searchFiles({
            connectionId: input.connectionId,
            driveId: descriptor.providerObjectId,
            limit,
            query,
            scope: this.#scope,
          });
        }
        for (const record of records) {
          this.#storeRecord(record, descriptor);
          if (
            record.permissionSnapshot.status === "active" &&
            !record.deletedAt
          ) {
            currentlyAuthorisedSourceIds.add(sourceId(record));
          }
        }
      }
      await this.#commit(() => undefined);
    } catch (error) {
      this.#replaceRecords(before);
      this.#replaceTombstones(beforeTombstones);
      this.#rebuildIndex();
      throw error;
    }
    return this.#index
      .search({
        contractVersion: WORKSPACE_CONTRACT_VERSION,
        limit,
        query,
        scope: this.#scope,
      })
      .filter(({ citation }) =>
        currentlyAuthorisedSourceIds.has(citation.sourceId),
      )
      .map(({ chunk, citation }) => {
        const source = this.#index.getSource(this.#scope, citation.sourceId);
        return {
          classification: source.classification,
          citation,
          snippet: chunk.content,
          rootId: source.rootId,
          sourceType:
            source.sourceType === "local_file" ? "file" : source.sourceType,
          title: source.title,
        };
      });
  }

  async sync(connectionId: string): Promise<MicrosoftSyncSummary> {
    return this.#exclusive(() => this.#sync(connectionId));
  }

  async #sync(connectionId: string): Promise<MicrosoftSyncSummary> {
    assertConnectionId(connectionId);
    const roots = this.#selectedRoots(connectionId).map(({ descriptor }) => ({
      connectionId: descriptor.connectionId,
      providerObjectId: descriptor.providerObjectId,
    }));
    let changed = 0;
    let deleted = 0;
    let hasMore = false;
    let rootsProcessed = 0;
    for (const rootIdentity of roots) {
      let pageCount = 0;
      let rootHasMore = true;
      while (rootHasMore && pageCount < MAX_SYNC_PAGES) {
        const root = this.#requireRoot(
          rootIdentity.connectionId,
          rootIdentity.providerObjectId,
        );
        const page = await this.#syncPage(root);
        await this.#commit(() => this.#applySyncPage(rootIdentity, page));
        changed += page.changes.length;
        deleted += page.deletedProviderObjectIds.length;
        rootHasMore = page.hasMore;
        pageCount += 1;
      }
      rootsProcessed += 1;
      hasMore ||= rootHasMore;
    }
    return { changed, deleted, hasMore, rootsProcessed };
  }

  async #syncPage(
    root: MicrosoftEvidenceRootState,
  ): Promise<ConnectorSyncPage> {
    const descriptor = root.descriptor;
    if (descriptor.kind === "microsoft_outlook") {
      return this.#connector.syncMailPage({
        connectionId: descriptor.connectionId,
        ...(root.cursor ? { cursor: root.cursor } : {}),
        folderId: descriptor.providerObjectId,
        scope: this.#scope,
      });
    }
    if (
      descriptor.kind === "microsoft_onedrive" ||
      descriptor.kind === "microsoft_sharepoint"
    ) {
      return this.#connector.syncDrivePage({
        connectionId: descriptor.connectionId,
        ...(root.cursor ? { cursor: root.cursor } : {}),
        driveId: descriptor.providerObjectId,
        scope: this.#scope,
      });
    }
    throw new MicrosoftEvidenceError("Microsoft evidence root is invalid.");
  }

  #applySyncPage(
    rootIdentity: { connectionId: string; providerObjectId: string },
    page: ConnectorSyncPage,
  ): void {
    const index = this.#rootIndex(
      rootIdentity.connectionId,
      rootIdentity.providerObjectId,
    );
    const root = this.#roots[index]!;
    assertCursor(page.cursor, root.descriptor, this.#scope);
    for (const record of page.changes)
      this.#storeRecord(record, root.descriptor);
    for (const providerObjectId of page.deletedProviderObjectIds) {
      assertProviderId(providerObjectId);
      this.#records.delete(
        recordKey(root.descriptor.connectionId, providerObjectId),
      );
      this.#tombstone(
        root.descriptor.connectionId,
        root.descriptor.providerObjectId,
        providerObjectId,
        page.cursor.updatedAt,
      );
    }
    this.#roots[index] = {
      cursor: cloneCursor(page.cursor),
      descriptor: root.descriptor,
      ...(!page.hasMore ? { lastSyncedAt: page.cursor.updatedAt } : {}),
      selected: true,
    };
  }

  #storeRecord(
    record: MicrosoftSourceRecord,
    descriptor: MicrosoftRootDescriptor,
  ): void {
    if (
      record.connectionId !== descriptor.connectionId ||
      record.rootProviderObjectId !== descriptor.providerObjectId
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence escaped its selected source root.",
      );
    }
    if (
      record.permissionSnapshot.connectionId !== descriptor.connectionId ||
      !record.permissionSnapshot.allowedUserIds.includes(this.#scope.userId)
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence is not authorised for this workspace user.",
      );
    }
    const key = recordKey(record.connectionId, record.providerObjectId);
    if (record.permissionSnapshot.status !== "active") {
      this.#records.delete(key);
      this.#tombstone(
        record.connectionId,
        record.rootProviderObjectId,
        record.providerObjectId,
        record.permissionSnapshot.capturedAt,
      );
      return;
    }
    this.#records.delete(key);
    this.#records.set(key, structuredClone(record));
    this.#tombstones.delete(key);
    if (this.#records.size > MAX_DURABLE_RECORDS) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence exceeds the founder-alpha durable record limit.",
      );
    }
  }

  async #commit(change: () => void): Promise<void> {
    const previousRoots = this.#roots.map(cloneRootState);
    const previousRecords = new Map(this.#records);
    const previousTombstones = [...this.#tombstones.values()];
    try {
      change();
      this.#rebuildIndex();
      const snapshot = this.snapshot();
      this.#localState?.save(snapshot);
      await this.#persist(snapshot);
    } catch (error) {
      this.#roots = previousRoots;
      this.#replaceRecords(previousRecords);
      this.#replaceTombstones(previousTombstones);
      this.#rebuildIndex();
      throw error;
    }
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#operationTail;
    let release = (): void => undefined;
    this.#operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  #rebuildIndex(): void {
    const index = new WorkspaceSourceIndex();
    index.createWorkspace({ name: "Founder workspace", scope: this.#scope });
    const selected = new Set(
      this.#roots
        .filter(({ selected }) => selected)
        .map(({ descriptor }) => rootKey(descriptor)),
    );
    for (const { descriptor, selected: isSelected } of this.#roots) {
      if (isSelected) index.createConnectorSourceRoot(descriptor);
    }
    for (const record of this.#records.values()) {
      if (selected.has(recordRootKey(record))) {
        index.upsertConnectorText(this.#scope, record);
      }
    }
    this.#index = index;
  }

  #replaceRecords(records: Map<string, MicrosoftSourceRecord>): void {
    this.#records.clear();
    for (const [key, value] of records) this.#records.set(key, value);
  }

  #replaceTombstones(tombstones: Iterable<MicrosoftEvidenceTombstone>): void {
    this.#tombstones.clear();
    for (const value of tombstones) {
      const cloned = cloneTombstone(value);
      this.#tombstones.set(
        recordKey(cloned.connectionId, cloned.providerObjectId),
        cloned,
      );
    }
  }

  #purgeRootEvidence(connectionId: string, rootProviderObjectId: string): void {
    for (const [key, record] of this.#records) {
      if (
        record.connectionId === connectionId &&
        record.rootProviderObjectId === rootProviderObjectId
      ) {
        this.#records.delete(key);
      }
    }
    for (const [key, tombstone] of this.#tombstones) {
      if (
        tombstone.connectionId === connectionId &&
        tombstone.rootProviderObjectId === rootProviderObjectId
      ) {
        this.#tombstones.delete(key);
      }
    }
  }

  #removeUnavailableTombstones(
    connectionId: string,
    availableRoots: ReadonlySet<string>,
  ): void {
    for (const [key, tombstone] of this.#tombstones) {
      if (
        tombstone.connectionId === connectionId &&
        !availableRoots.has(
          `${tombstone.connectionId}:${tombstone.rootProviderObjectId}`,
        )
      ) {
        this.#tombstones.delete(key);
      }
    }
  }

  #tombstone(
    connectionId: string,
    rootProviderObjectId: string,
    providerObjectId: string,
    tombstonedAt: string,
  ): void {
    this.#tombstones.set(recordKey(connectionId, providerObjectId), {
      connectionId,
      providerObjectId,
      rootProviderObjectId,
      tombstonedAt,
    });
  }

  #baselines(): MicrosoftEvidenceBaseline[] {
    return this.#roots
      .filter(({ selected }) => selected)
      .map(({ cursor, descriptor, lastSyncedAt }) => {
        const rootRecords = [...this.#records.values()]
          .filter((record) => recordRootKey(record) === rootKey(descriptor))
          .map(cloneRecord);
        return {
          recordCount: rootRecords.length,
          recordsHash: evidenceRecordsHash(rootRecords),
          rootKey: rootKey(descriptor),
          syncedAt:
            cursor?.updatedAt ?? lastSyncedAt ?? new Date(0).toISOString(),
        };
      })
      .sort((left, right) => left.rootKey.localeCompare(right.rootKey));
  }

  #selectedRoots(connectionId: string): readonly MicrosoftEvidenceRootState[] {
    const roots = this.#roots.filter(
      ({ descriptor, selected }) =>
        selected && descriptor.connectionId === connectionId,
    );
    if (!roots.length) {
      throw new MicrosoftEvidenceError(
        "Select at least one Microsoft source before searching or syncing.",
      );
    }
    return roots;
  }

  #requireRoot(
    connectionId: string,
    providerObjectId: string,
  ): MicrosoftEvidenceRootState {
    return this.#roots[this.#rootIndex(connectionId, providerObjectId)]!;
  }

  #rootIndex(connectionId: string, providerObjectId: string): number {
    const index = this.#roots.findIndex(
      ({ descriptor }) =>
        descriptor.connectionId === connectionId &&
        descriptor.providerObjectId === providerObjectId,
    );
    if (index < 0) {
      throw new MicrosoftEvidenceError(
        "Microsoft source root is not available in this connection.",
      );
    }
    return index;
  }
}

export function validateEvidenceState(
  value: unknown,
  scope: WorkspaceScope,
): MicrosoftEvidenceState {
  if (
    !isRecord(value) ||
    !Array.isArray(value.roots) ||
    value.roots.length > MAX_ROOTS
  ) {
    throw new MicrosoftEvidenceError("Microsoft evidence state is invalid.");
  }
  const isLegacy = value.version === 1 || value.version === 2;
  if (!isLegacy && value.version !== MICROSOFT_EVIDENCE_STATE_VERSION) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence state version is invalid.",
    );
  }
  const roots = value.roots.map((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.selected !== "boolean" ||
      !isRecord(candidate.descriptor)
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence root state is invalid.",
      );
    }
    const descriptor =
      candidate.descriptor as unknown as MicrosoftRootDescriptor;
    assertDescriptor(descriptor, scope);
    const cursor = candidate.cursor;
    if (cursor !== undefined) {
      if (!candidate.selected || !isRecord(cursor)) {
        throw new MicrosoftEvidenceError(
          "Microsoft evidence cursor is invalid.",
        );
      }
      assertCursor(cursor as unknown as ConnectorSyncCursor, descriptor, scope);
    }
    if (
      candidate.lastSyncedAt !== undefined &&
      !isoDate(candidate.lastSyncedAt)
    ) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence sync time is invalid.",
      );
    }
    return {
      ...(cursor
        ? { cursor: cloneCursor(cursor as unknown as ConnectorSyncCursor) }
        : {}),
      descriptor: cloneDescriptor(descriptor),
      ...(candidate.lastSyncedAt
        ? { lastSyncedAt: String(candidate.lastSyncedAt) }
        : {}),
      selected: candidate.selected,
    };
  });
  const keys = roots.map(({ descriptor }) => rootKey(descriptor));
  if (new Set(keys).size !== keys.length) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence roots contain duplicates.",
    );
  }
  if (isLegacy) {
    // A legacy cursor has no matching persisted normalised evidence baseline.
    // Retain safe root selection, but force a full delta rebuild on next sync.
    return {
      baselines: roots
        .filter(({ selected }) => selected)
        .map(({ descriptor }) => ({
          recordCount: 0,
          recordsHash: evidenceRecordsHash([]),
          rootKey: rootKey(descriptor),
          syncedAt: new Date(0).toISOString(),
        })),
      records: [],
      roots: roots.map(({ descriptor, selected }) => ({
        descriptor,
        selected,
      })),
      tombstones: [],
      version: MICROSOFT_EVIDENCE_STATE_VERSION,
    };
  }
  if (
    !Array.isArray(value.records) ||
    !Array.isArray(value.baselines) ||
    !Array.isArray(value.tombstones) ||
    value.records.length > MAX_DURABLE_RECORDS ||
    value.tombstones.length > MAX_DURABLE_RECORDS
  ) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence durable state is invalid.",
    );
  }
  const rootsByKey = new Map(
    roots.map((root) => [rootKey(root.descriptor), root]),
  );
  const records = value.records.map((candidate) => {
    const record = candidate as MicrosoftSourceRecord;
    const root = rootsByKey.get(recordRootKey(record));
    if (!root || !root.selected) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence record must belong to a selected root.",
      );
    }
    assertStoredRecord(record, root.descriptor, scope);
    return cloneRecord(record);
  });
  const recordKeys = records.map((record) =>
    recordKey(record.connectionId, record.providerObjectId),
  );
  if (new Set(recordKeys).size !== recordKeys.length) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence records contain duplicates.",
    );
  }
  const tombstones = value.tombstones.map((candidate) =>
    validateTombstone(candidate, rootsByKey, scope),
  );
  const tombstoneKeys = tombstones.map((tombstone) =>
    recordKey(tombstone.connectionId, tombstone.providerObjectId),
  );
  if (new Set(tombstoneKeys).size !== tombstoneKeys.length) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence tombstones contain duplicates.",
    );
  }
  if (tombstoneKeys.some((key) => recordKeys.includes(key))) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence cannot persist an active record and tombstone together.",
    );
  }
  const baselines = value.baselines.map((candidate) =>
    validateBaseline(candidate, rootsByKey, records),
  );
  const baselinesByRoot = new Map(
    baselines.map((baseline) => [baseline.rootKey, baseline]),
  );
  if (baselinesByRoot.size !== baselines.length) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence baselines contain duplicates.",
    );
  }
  for (const root of roots) {
    const key = rootKey(root.descriptor);
    if (root.selected && !baselinesByRoot.has(key)) {
      throw new MicrosoftEvidenceError(
        "Microsoft evidence selected root is missing its durable baseline.",
      );
    }
    if (root.cursor && !baselinesByRoot.has(key)) {
      throw new MicrosoftEvidenceError(
        "A Microsoft delta cursor requires a complete durable baseline.",
      );
    }
  }
  const state = {
    baselines,
    records,
    roots,
    tombstones,
    version: MICROSOFT_EVIDENCE_STATE_VERSION,
  };
  assertMicrosoftEvidenceStateV3(contractProjection(state, scope));
  return state;
}

function emptyEvidenceState(): MicrosoftEvidenceState {
  return {
    baselines: [],
    records: [],
    roots: [],
    tombstones: [],
    version: MICROSOFT_EVIDENCE_STATE_VERSION,
  };
}

/** Fail closed on a corrupt latest durable generation while retaining safe roots for rebuild. */
function recoverEvidenceState(
  value: unknown,
  scope: WorkspaceScope,
): MicrosoftEvidenceState | undefined {
  if (!isRecord(value) || !Array.isArray(value.roots)) return undefined;
  try {
    return validateEvidenceState({ roots: value.roots, version: 1 }, scope);
  } catch {
    return undefined;
  }
}

function validateBaseline(
  candidate: unknown,
  roots: ReadonlyMap<string, MicrosoftEvidenceRootState>,
  records: readonly MicrosoftSourceRecord[],
): MicrosoftEvidenceBaseline {
  if (
    !isRecord(candidate) ||
    typeof candidate.rootKey !== "string" ||
    typeof candidate.recordCount !== "number" ||
    !Number.isSafeInteger(candidate.recordCount) ||
    candidate.recordCount < 0 ||
    typeof candidate.recordsHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(candidate.recordsHash) ||
    !isoDate(candidate.syncedAt)
  ) {
    throw new MicrosoftEvidenceError("Microsoft evidence baseline is invalid.");
  }
  const root = roots.get(candidate.rootKey);
  if (!root || !root.selected) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence baseline must belong to a selected root.",
    );
  }
  const rootRecords = records.filter(
    (record) => recordRootKey(record) === candidate.rootKey,
  );
  if (
    candidate.recordCount !== rootRecords.length ||
    candidate.recordsHash !== evidenceRecordsHash(rootRecords)
  ) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence baseline does not match durable records.",
    );
  }
  return {
    recordCount: candidate.recordCount,
    recordsHash: candidate.recordsHash,
    rootKey: candidate.rootKey,
    syncedAt: candidate.syncedAt,
  };
}

function validateTombstone(
  candidate: unknown,
  roots: ReadonlyMap<string, MicrosoftEvidenceRootState>,
  scope: WorkspaceScope,
): MicrosoftEvidenceTombstone {
  if (
    !isRecord(candidate) ||
    typeof candidate.connectionId !== "string" ||
    typeof candidate.rootProviderObjectId !== "string" ||
    typeof candidate.providerObjectId !== "string" ||
    !isoDate(candidate.tombstonedAt)
  ) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence tombstone is invalid.",
    );
  }
  assertConnectionId(candidate.connectionId);
  assertProviderId(candidate.rootProviderObjectId);
  assertProviderId(candidate.providerObjectId);
  const root = roots.get(
    `${candidate.connectionId}:${candidate.rootProviderObjectId}`,
  );
  if (!root || !root.selected || !sameScope(root.descriptor.scope, scope)) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence tombstone must belong to a selected root.",
    );
  }
  return {
    connectionId: candidate.connectionId,
    providerObjectId: candidate.providerObjectId,
    rootProviderObjectId: candidate.rootProviderObjectId,
    tombstonedAt: candidate.tombstonedAt,
  };
}

function assertStoredRecord(
  record: MicrosoftSourceRecord,
  descriptor: MicrosoftRootDescriptor,
  scope: WorkspaceScope,
): void {
  if (
    !isRecord(record) ||
    record.connectionId !== descriptor.connectionId ||
    record.rootProviderObjectId !== descriptor.providerObjectId ||
    !isRecord(record.permissionSnapshot) ||
    record.permissionSnapshot.connectionId !== descriptor.connectionId ||
    record.permissionSnapshot.status !== "active" ||
    !record.permissionSnapshot.allowedUserIds.includes(scope.userId)
  ) {
    throw new MicrosoftEvidenceError("Microsoft evidence record is invalid.");
  }
  const index = new WorkspaceSourceIndex();
  index.createWorkspace({ name: "Founder workspace", scope });
  index.createConnectorSourceRoot(descriptor);
  try {
    index.upsertConnectorText(scope, record);
  } catch {
    throw new MicrosoftEvidenceError("Microsoft evidence record is invalid.");
  }
}

function contractProjection(
  state: MicrosoftEvidenceState,
  scope: WorkspaceScope,
) {
  const rootIds = new Map(
    state.roots.map((root) => [
      rootKey(root.descriptor),
      opaqueEvidenceId("root", rootKey(root.descriptor)),
    ]),
  );
  return {
    baselines: state.baselines.map((baseline) => ({
      recordCount: baseline.recordCount,
      recordsHash: baseline.recordsHash,
      rootId: rootIds.get(baseline.rootKey)!,
      syncedAt: baseline.syncedAt,
    })),
    contractVersion: MICROSOFT_EVIDENCE_V3_CONTRACT_VERSION,
    records: state.records.map((record) => ({
      checksum: evidenceRecordsHash([record]),
      connectionId: record.connectionId,
      permissionStatus: "active" as const,
      rootId: rootIds.get(recordRootKey(record))!,
      scope,
      sourceId: opaqueEvidenceId(
        "source",
        recordKey(record.connectionId, record.providerObjectId),
      ),
      versionId: opaqueEvidenceId("version", record.version),
    })),
    roots: state.roots.map((root) => ({
      connectionId: root.descriptor.connectionId,
      ...(root.cursor ? { cursor: root.cursor.cursor } : {}),
      rootId: rootIds.get(rootKey(root.descriptor))!,
      scope,
      selected: root.selected,
      ...(root.lastSyncedAt ? { syncedAt: root.lastSyncedAt } : {}),
    })),
  };
}

function opaqueEvidenceId(kind: string, value: string): string {
  return `${kind}_${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

function evidenceRecordsHash(
  records: readonly MicrosoftSourceRecord[],
): string {
  return createHash("sha256")
    .update(
      stableJson(
        [...records]
          .map(cloneRecord)
          .sort((left, right) =>
            recordKey(left.connectionId, left.providerObjectId).localeCompare(
              recordKey(right.connectionId, right.providerObjectId),
            ),
          ),
      ),
      "utf8",
    )
    .digest("hex");
}

function assertDescriptor(
  value: MicrosoftRootDescriptor,
  scope: WorkspaceScope,
  connectionId?: string,
): void {
  if (
    !isRecord(value) ||
    typeof value.connectionId !== "string" ||
    (connectionId !== undefined && value.connectionId !== connectionId) ||
    ![
      "microsoft_outlook",
      "microsoft_onedrive",
      "microsoft_sharepoint",
    ].includes(String(value.kind)) ||
    typeof value.name !== "string" ||
    !value.name.trim() ||
    value.name.length > 512 ||
    typeof value.providerObjectId !== "string" ||
    (value.kind === "microsoft_sharepoint"
      ? typeof value.providerParentObjectId !== "string"
      : value.providerParentObjectId !== undefined) ||
    !isRecord(value.scope) ||
    !sameScope(value.scope as unknown as WorkspaceScope, scope) ||
    (value.deepLink !== undefined && !httpsUrl(value.deepLink))
  ) {
    throw new MicrosoftEvidenceError("Microsoft source root is invalid.");
  }
  assertConnectionId(value.connectionId);
  assertProviderId(value.providerObjectId);
  if (value.providerParentObjectId !== undefined) {
    assertProviderId(value.providerParentObjectId);
  }
}

function assertSiteDescriptor(
  value: MicrosoftSharePointSiteDescriptor,
  scope: WorkspaceScope,
  connectionId: string,
): void {
  if (
    !isRecord(value) ||
    value.connectionId !== connectionId ||
    typeof value.name !== "string" ||
    !value.name.trim() ||
    value.name.length > 512 ||
    typeof value.providerObjectId !== "string" ||
    !isRecord(value.scope) ||
    !sameScope(value.scope as unknown as WorkspaceScope, scope) ||
    (value.deepLink !== undefined && !httpsUrl(value.deepLink))
  ) {
    throw new MicrosoftEvidenceError(
      "Microsoft SharePoint site descriptor is invalid.",
    );
  }
  assertConnectionId(value.connectionId);
  assertProviderId(value.providerObjectId);
}

function assertCursor(
  value: ConnectorSyncCursor,
  descriptor: MicrosoftRootDescriptor,
  scope: WorkspaceScope,
): void {
  if (
    !isRecord(value) ||
    value.connectionId !== descriptor.connectionId ||
    value.rootProviderObjectId !== descriptor.providerObjectId ||
    !isRecord(value.scope) ||
    !sameScope(value.scope as unknown as WorkspaceScope, scope) ||
    typeof value.cursor !== "string" ||
    !isoDate(value.updatedAt)
  ) {
    throw new MicrosoftEvidenceError("Microsoft evidence cursor is invalid.");
  }
  validateGraphUrl(value.cursor);
}

function cloneRootState(
  value: MicrosoftEvidenceRootState,
): MicrosoftEvidenceRootState {
  return {
    ...(value.cursor ? { cursor: cloneCursor(value.cursor) } : {}),
    descriptor: cloneDescriptor(value.descriptor),
    ...(value.lastSyncedAt ? { lastSyncedAt: value.lastSyncedAt } : {}),
    selected: value.selected,
  };
}

function cloneDescriptor(
  value: MicrosoftRootDescriptor,
): MicrosoftRootDescriptor {
  return {
    connectionId: value.connectionId,
    ...(value.deepLink ? { deepLink: value.deepLink } : {}),
    kind: value.kind,
    name: value.name,
    providerObjectId: value.providerObjectId,
    ...(value.providerParentObjectId
      ? { providerParentObjectId: value.providerParentObjectId }
      : {}),
    scope: { ...value.scope },
  };
}

function cloneSiteDescriptor(
  value: MicrosoftSharePointSiteDescriptor,
): MicrosoftSharePointSiteDescriptor {
  return {
    connectionId: value.connectionId,
    ...(value.deepLink ? { deepLink: value.deepLink } : {}),
    name: value.name,
    providerObjectId: value.providerObjectId,
    scope: { ...value.scope },
  };
}

function cloneCursor(value: ConnectorSyncCursor): ConnectorSyncCursor {
  return {
    connectionId: value.connectionId,
    cursor: value.cursor,
    rootProviderObjectId: value.rootProviderObjectId,
    scope: { ...value.scope },
    updatedAt: value.updatedAt,
  };
}

function cloneRecord(value: MicrosoftSourceRecord): MicrosoftSourceRecord {
  return structuredClone(value);
}

function cloneTombstone(
  value: MicrosoftEvidenceTombstone,
): MicrosoftEvidenceTombstone {
  return {
    connectionId: value.connectionId,
    providerObjectId: value.providerObjectId,
    rootProviderObjectId: value.rootProviderObjectId,
    tombstonedAt: value.tombstonedAt,
  };
}

function validatedScope(value: WorkspaceScope): WorkspaceScope {
  for (const identifier of [value.tenantId, value.userId, value.workspaceId]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(identifier)) {
      throw new MicrosoftEvidenceError("Microsoft evidence scope is invalid.");
    }
  }
  return { ...value };
}

function boundedQuery(value: string): string {
  const query = value.trim();
  if (
    !query ||
    query.length > MAX_QUERY_LENGTH ||
    hasControlCharacters(query)
  ) {
    throw new MicrosoftEvidenceError("Microsoft evidence query is invalid.");
  }
  return query;
}

async function requireExactSiteResolver(
  connector: EvidenceConnector,
  scope: WorkspaceScope,
  connectionId: string,
  siteUrl: string,
): Promise<MicrosoftSharePointSiteDescriptor> {
  if (!connector.resolveSharePointSite) {
    throw new MicrosoftEvidenceError(
      "Exact SharePoint URL resolution is unavailable.",
    );
  }
  return connector.resolveSharePointSite(scope, connectionId, siteUrl);
}

function boundedLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_RESULTS) {
    throw new MicrosoftEvidenceError(
      `Microsoft evidence result limit must be between 1 and ${MAX_RESULTS}.`,
    );
  }
  return value;
}

function assertConnectionId(value: string): void {
  if (!/^conn_ms_[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new MicrosoftEvidenceError(
      "Microsoft connection identifier is invalid.",
    );
  }
}

function assertProviderId(value: string): void {
  if (!value || value.length > 2_048 || hasControlCharacters(value)) {
    throw new MicrosoftEvidenceError(
      "Microsoft provider identifier is invalid.",
    );
  }
}

function rootKey(value: MicrosoftRootDescriptor): string {
  return `${value.connectionId}:${value.providerObjectId}`;
}

function recordRootKey(value: MicrosoftSourceRecord): string {
  return `${value.connectionId}:${value.rootProviderObjectId}`;
}

function recordKey(connectionId: string, providerObjectId: string): string {
  return `${connectionId}:${providerObjectId}`;
}

function sourceId(record: MicrosoftSourceRecord): string {
  return `src_ms_${createHash("sha256")
    .update(`${record.connectionId}:${record.providerObjectId}`)
    .digest("hex")
    .slice(0, 24)}`;
}

function rootId(descriptor: MicrosoftRootDescriptor): string {
  return `root_ms_${createHash("sha256")
    .update(
      `${descriptor.connectionId}:${descriptor.kind}:${descriptor.providerObjectId}`,
    )
    .digest("hex")
    .slice(0, 24)}`;
}

function boundSourceDeepLink(
  root: MicrosoftRootDescriptor,
  sourceValue: string,
): string {
  const source = new URL(sourceValue);
  if (root.kind === "microsoft_outlook") return source.toString();
  if (!root.deepLink) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence source root has no trusted SharePoint link boundary.",
    );
  }
  const boundary = new URL(root.deepLink);
  if (
    source.protocol !== "https:" ||
    source.origin !== boundary.origin ||
    sharePointSitePath(source) !== sharePointSitePath(boundary)
  ) {
    throw new MicrosoftEvidenceError(
      "Microsoft evidence source link escaped its selected SharePoint site.",
    );
  }
  return source.toString();
}

function sharePointSitePath(value: URL): string {
  const segments = value.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  if (["sites", "teams", "personal"].includes(segments[0] ?? "")) {
    return `/${segments.slice(0, 2).join("/")}`;
  }
  return `/${segments[0] ?? ""}`;
}

function sameScope(left: WorkspaceScope, right: WorkspaceScope): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function httpsUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => character.charCodeAt(0) < 32);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
