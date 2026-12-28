import { createHash } from "node:crypto";

import { calendar_v3 } from "@googleapis/calendar";
import { drive_v3 } from "@googleapis/drive";
import { gmail_v1 } from "@googleapis/gmail";
import {
  CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  assertAccountConnectionV2,
  assertCanonicalScopeV2,
  assertConnectRequestV2,
  assertConnectionRequestV2,
  assertGrantResourceRequestV2,
  assertOpenSourceRequestV2,
  assertResourceGrantV2,
  assertRevokeRequestV2,
  assertSyncResourceRequestV2,
  type AccountConnectionV2,
  type CanonicalScopeV2,
  type ConnectorHealthV2,
  type ConnectorManifestV2,
  type EvidenceGenerationV2,
  type OpenSourceResultV2,
  type ResourceGrantV2,
  type ResourceOptionV2,
} from "@teyrin/contracts";
import {
  deriveConnectorLifecycleV2,
  type ConnectorAdapterV2,
} from "@teyrin/connector-fabric";
import {
  LocalStateStore,
  stableJson,
  type LocalStateProfileKeyProvider,
} from "@teyrin/local-state";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";

import { GOOGLE_WRITE_SCOPES } from "./live.js";
import { GOOGLE_SCOPES } from "./scopes.js";

export { GOOGLE_SCOPES };
export * from "./live.js";

const GOOGLE_MANIFEST_SEED = {
  authModes: ["delegated_pkce"],
  contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
  dataClasses: [
    "calendar_content",
    "file_content",
    "identity_metadata",
    "mail_content",
  ],
  deniedCapabilities: [
    "arbitrary.command",
    "google.calendar.write",
    "google.contacts.write",
    "google.files.write",
    "google.mail.send",
    "secret.read",
  ],
  id: "manifest_google_read_v2",
  limits: {
    maxAttempts: 3,
    maxItemsPerRequest: 500,
    maxResponseBytes: 8 * 1024 * 1024,
    timeoutMs: 30_000,
  },
  normalizerVersion: "google_normalizer_v1",
  provider: "google",
  readMethods: [
    "google.calendar.events.read",
    "google.drive.files.read",
    "google.gmail.messages.read",
  ],
  resourceKinds: ["google.calendar", "google.drive", "google.gmail.label"],
  retryPolicy: {
    baseDelayMs: 2_000,
    maxAttempts: 3,
    retryableErrors: ["rate_limited", "unavailable"],
  },
  reviewedAt: "2026-08-20T00:00:00.000Z",
  transport: "official_sdk",
} as const;

export const GOOGLE_CONNECTOR_MANIFEST_V2: ConnectorManifestV2 = deepFreeze({
  ...GOOGLE_MANIFEST_SEED,
  manifestHash: sha256(stableJson(GOOGLE_MANIFEST_SEED)),
});

export type GoogleResourceKindV1 =
  "google.calendar" | "google.drive" | "google.gmail.label";

export interface GoogleConnectedIdentityV1 {
  readonly displayIdentity: string;
  readonly providerPrincipalId: string;
}

export interface GoogleResourceDescriptorV1 {
  readonly displayName: string;
  readonly kind: GoogleResourceKindV1;
  readonly parentId?: string;
  readonly providerResourceId: string;
}

export interface GoogleEvidenceItemV1 {
  readonly content: string;
  readonly id: string;
  readonly mimeType: string;
  readonly modifiedAt?: string;
  readonly safeUrl?: string;
  readonly title: string;
  readonly version: string;
}

export interface GoogleReadTransportV1 {
  discoverResources(input: {
    readonly connectionId: string;
  }): Promise<readonly GoogleResourceDescriptorV1[]>;
  syncResource(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly kind: GoogleResourceKindV1;
    readonly providerResourceId: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly GoogleEvidenceItemV1[]>;
}

export interface GoogleCredentialCustodyV1 {
  grantWorkspaceCredential(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<void>;
  revokeAccountCredential(connectionId: string): Promise<void>;
  revokeWorkspaceCredential(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<void>;
}

/** Principal-owned connection authority supplied by Electron main. */
export interface GooglePrincipalAccountStoreV1 {
  list(): readonly AccountConnectionV2[];
  mutate(
    idempotencyKey: string,
    request: unknown,
    update: (
      accounts: readonly AccountConnectionV2[],
    ) => readonly AccountConnectionV2[],
  ): readonly AccountConnectionV2[];
}

/** Main-only refresh credential contract implemented by the secret broker. */
export interface GoogleRefreshCredentialBrokerV1 {
  issueGoogleAccessToken(input: {
    readonly connectionId: string;
    readonly grantId?: string;
    readonly requestedScopes: readonly string[];
  }): Promise<{ readonly accessToken: string; readonly expiresAt: string }>;
  issueGoogleRefreshCredential(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): Promise<{
    readonly clientId: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
  }>;
  revokeGoogleCredential(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): Promise<void>;
  storeGoogleRefreshCredential(input: {
    readonly clientId: string;
    readonly connectionId: string;
    readonly grantId?: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
  }): Promise<void>;
}

interface StoredGoogleEvidenceV1 extends GoogleEvidenceItemV1 {
  readonly classification: ResourceGrantV2["classificationCeiling"];
  readonly connectionId: string;
  readonly generation: number;
  readonly grantId: string;
  readonly locatorId: string;
  readonly observedAt: string;
  readonly scope: CanonicalScopeV2;
}

export interface GoogleRepositoryStateV1 {
  readonly evidence: readonly StoredGoogleEvidenceV1[];
  readonly generations: readonly EvidenceGenerationV2[];
  readonly grants: readonly ResourceGrantV2[];
  readonly revision: number;
}

interface GoogleRepositoryEventV1 {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly state: GoogleRepositoryStateV1;
}

const GOOGLE_STATE_TABLE = "google_connector_state";
const GOOGLE_STATE_RESOURCE = "google_connector_catalogue";

/** Encrypted, exact-workspace canonical persistence for the new V2-only provider. */
export class GoogleConnectorRepositoryV1 {
  readonly #scope: CanonicalScopeV2;
  readonly #store: LocalStateStore;

  constructor(options: {
    readonly scope: CanonicalScopeV2;
    readonly store: LocalStateStore;
  }) {
    assertCanonicalScopeV2(options.scope, "Google repository scope");
    this.#scope = { ...options.scope };
    this.#store = options.store;
    this.#assertState(this.state());
  }

  static create(options: {
    readonly databasePath: string;
    readonly keyProvider: LocalStateProfileKeyProvider;
    readonly profileId: string;
    readonly scope: CanonicalScopeV2;
  }): GoogleConnectorRepositoryV1 {
    return new GoogleConnectorRepositoryV1({
      scope: options.scope,
      store: new LocalStateStore({
        databasePath: options.databasePath,
        keyProvider: options.keyProvider,
        profileId: options.profileId,
      }),
    });
  }

  close(): void {
    this.#store.close();
  }

  state(): GoogleRepositoryStateV1 {
    const latest = this.#store.latestHistory<GoogleRepositoryEventV1>(
      GOOGLE_STATE_TABLE,
      this.#scope,
      GOOGLE_STATE_RESOURCE,
    )?.payload.state;
    if (latest === undefined) return emptyState();
    this.#assertState(latest);
    return cloneState(latest);
  }

  mutate(
    idempotencyKey: string,
    request: unknown,
    update: (state: GoogleRepositoryStateV1) => GoogleRepositoryStateV1,
  ): GoogleRepositoryStateV1 {
    assertId(idempotencyKey, "Google idempotency key");
    const requestHash = sha256(stableJson(request));
    return this.#store.transaction((transaction) => {
      const rows = transaction.list<GoogleRepositoryEventV1>(
        GOOGLE_STATE_TABLE,
        this.#scope,
        GOOGLE_STATE_RESOURCE,
      );
      const replay = rows.find(
        (row) => row.payload.idempotencyKey === idempotencyKey,
      );
      if (replay) {
        if (replay.payload.requestHash !== requestHash) {
          throw new TypeError(
            "Google idempotency key was reused with a changed request.",
          );
        }
        this.#assertState(replay.payload.state);
        return cloneState(replay.payload.state);
      }
      const current =
        rows.length === 0 ? emptyState() : rows.at(-1)!.payload.state;
      this.#assertState(current);
      const next = update(cloneState(current));
      this.#assertState(next);
      transaction.write<GoogleRepositoryEventV1>({
        idempotencyKey,
        payload: { idempotencyKey, requestHash, state: next },
        resourceId: GOOGLE_STATE_RESOURCE,
        scope: this.#scope,
        sequence: rows.length + 1,
        table: GOOGLE_STATE_TABLE,
      });
      return cloneState(next);
    });
  }

  #assertState(state: GoogleRepositoryStateV1): void {
    if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
      throw new TypeError("Google repository revision is invalid.");
    }
    for (const grant of state.grants) {
      assertResourceGrantV2(grant);
      if (grant.provider !== "google" || !sameScope(grant.scope, this.#scope)) {
        throw new TypeError("Google grant escaped its workspace scope.");
      }
    }
    for (const item of state.evidence) {
      if (!sameScope(item.scope, this.#scope)) {
        throw new TypeError("Google evidence escaped its workspace scope.");
      }
      assertId(item.locatorId, "Google evidence locator");
    }
  }
}

export class GoogleConnectorAdapterV2 implements ConnectorAdapterV2 {
  readonly manifest = GOOGLE_CONNECTOR_MANIFEST_V2;
  readonly #connectAccount: () => Promise<GoogleConnectedIdentityV1>;
  readonly #custody: GoogleCredentialCustodyV1;
  readonly #now: () => Date;
  readonly #accounts: GooglePrincipalAccountStoreV1;
  readonly #repository: GoogleConnectorRepositoryV1;
  readonly #scope: CanonicalScopeV2;
  readonly #transport: GoogleReadTransportV1;

  constructor(options: {
    readonly connectAccount: () => Promise<GoogleConnectedIdentityV1>;
    readonly custody: GoogleCredentialCustodyV1;
    readonly now?: () => Date;
    readonly principalAccounts: GooglePrincipalAccountStoreV1;
    readonly repository: GoogleConnectorRepositoryV1;
    readonly scope: CanonicalScopeV2;
    readonly transport: GoogleReadTransportV1;
  }) {
    assertCanonicalScopeV2(options.scope, "Google adapter scope");
    this.#connectAccount = options.connectAccount;
    this.#custody = options.custody;
    this.#now = options.now ?? (() => new Date());
    this.#accounts = options.principalAccounts;
    this.#repository = options.repository;
    this.#scope = { ...options.scope };
    this.#transport = options.transport;
  }

  async connect(request: Parameters<ConnectorAdapterV2["connect"]>[0]) {
    assertConnectRequestV2(request);
    const identity = await this.#connectAccount();
    const now = this.#now().toISOString();
    const id = googleConnectionId(identity.providerPrincipalId);
    const account: AccountConnectionV2 = {
      authMode: "delegated_pkce",
      checkedAt: now,
      connectedAt: now,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: boundedText(identity.displayIdentity, 240),
      id,
      manifestHash: this.manifest.manifestHash,
      manifestId: this.manifest.id,
      principal: {
        tenantId: this.#scope.tenantId,
        userId: this.#scope.userId,
      },
      provider: "google",
      status: "connected",
    };
    assertAccountConnectionV2(account);
    const accounts = this.#accounts.mutate(
      request.idempotencyKey,
      request,
      (current) => [...current.filter((item) => item.id !== id), account],
    );
    return accounts.find((item) => item.id === id)!;
  }

  async refresh(request: Parameters<ConnectorAdapterV2["refresh"]>[0]) {
    assertConnectionRequestV2(request);
    this.#account(request.connectionId);
    await this.#transport.discoverResources({
      connectionId: request.connectionId,
    });
    const now = this.#now().toISOString();
    const accounts = this.#accounts.mutate(
      `${request.requestId}_refresh`,
      request,
      (current) =>
        current.map((item) =>
          item.id === request.connectionId
            ? { ...item, checkedAt: now, status: "connected" }
            : item,
        ),
    );
    return accounts.find((item) => item.id === request.connectionId)!;
  }

  async discoverResources(
    request: Parameters<ConnectorAdapterV2["discoverResources"]>[0],
  ) {
    assertConnectionRequestV2(request);
    this.#account(request.connectionId);
    const resources = await this.#transport.discoverResources({
      connectionId: request.connectionId,
    });
    if (resources.length > this.manifest.limits.maxItemsPerRequest) {
      throw new TypeError("Google resource discovery exceeded its manifest.");
    }
    return resources.map((resource): ResourceOptionV2 => ({
      connectionId: request.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayName: boundedText(resource.displayName, 240),
      id: resourceOptionId(
        request.connectionId,
        resource.kind,
        resource.providerResourceId,
      ),
      ...(resource.parentId
        ? { parentId: boundedId("google_parent", resource.parentId) }
        : {}),
      provider: "google",
      resourceKind: resource.kind,
      selectable: true,
    }));
  }

  async grantResource(
    request: Parameters<ConnectorAdapterV2["grantResource"]>[0],
  ) {
    assertGrantResourceRequestV2(request);
    this.#account(request.connectionId);
    const resources = await this.#transport.discoverResources({
      connectionId: request.connectionId,
    });
    const selected = resources.find(
      (resource) =>
        resourceOptionId(
          request.connectionId,
          resource.kind,
          resource.providerResourceId,
        ) === request.resourceOptionId,
    );
    if (!selected)
      throw new TypeError("Google resource option is unavailable.");
    const id = boundedId(
      "grant_google",
      `${request.connectionId}:${selected.kind}:${selected.providerResourceId}`,
    );
    const existingGrant = this.#repository
      .state()
      .grants.some((item) => item.id === id && item.status === "active");
    if (!existingGrant) {
      await this.#custody.grantWorkspaceCredential({
        connectionId: request.connectionId,
        grantId: id,
      });
    }
    const now = this.#now().toISOString();
    const grant: ResourceGrantV2 = {
      capabilityMethods: [readMethod(selected.kind)],
      checkedAt: now,
      classificationCeiling: request.classificationCeiling,
      connectionId: request.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayName: boundedText(selected.displayName, 240),
      grantedAt: now,
      id,
      provider: "google",
      providerResourceId: boundedText(selected.providerResourceId, 512),
      resourceKind: selected.kind,
      scope: this.#scope,
      status: "active",
    };
    assertResourceGrantV2(grant);
    try {
      const state = this.#repository.mutate(
        request.idempotencyKey,
        request,
        (current) => ({
          ...current,
          grants: [...current.grants.filter((item) => item.id !== id), grant],
          revision: current.revision + 1,
        }),
      );
      return state.grants.find((item) => item.id === id)!;
    } catch (error) {
      if (!existingGrant) {
        await this.#custody.revokeWorkspaceCredential({
          connectionId: request.connectionId,
          grantId: id,
        });
      }
      throw error;
    }
  }

  async sync(request: Parameters<ConnectorAdapterV2["sync"]>[0]) {
    assertSyncResourceRequestV2(request);
    const grant = this.#grant(request.connectionId, request.grantId);
    const startedAt = this.#now().toISOString();
    const items = await this.#transport.syncResource({
      connectionId: request.connectionId,
      grantId: grant.id,
      kind: grant.resourceKind as GoogleResourceKindV1,
      providerResourceId: grant.providerResourceId,
    });
    if (items.length > this.manifest.limits.maxItemsPerRequest) {
      throw new TypeError("Google sync exceeded its item boundary.");
    }
    const prior = this.#repository
      .state()
      .generations.filter((item) => item.grantId === grant.id)
      .sort((left, right) => left.generation - right.generation)
      .at(-1);
    const generation = (prior?.generation ?? 0) + 1;
    const observedAt = this.#now().toISOString();
    const evidence = items.map((item): StoredGoogleEvidenceV1 => ({
      ...item,
      classification: grant.classificationCeiling,
      connectionId: grant.connectionId,
      generation,
      grantId: grant.id,
      locatorId: boundedId(
        "evidence_google",
        `${grant.id}:${item.id}:${item.version}`,
      ),
      observedAt,
      scope: this.#scope,
    }));
    const result: EvidenceGenerationV2 = {
      completedAt: observedAt,
      componentIds: evidence
        .map((item) => item.locatorId)
        .sort(compareCodePoints),
      connectionId: grant.connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      generation,
      grantId: grant.id,
      id: boundedId(
        "generation_google",
        `${grant.id}:${generation}:${stableJson(evidence.map((item) => item.locatorId))}`,
      ),
      omissions: [],
      scope: this.#scope,
      snapshotId: boundedId(
        "snapshot_google",
        `${grant.id}:${generation}:${observedAt}`,
      ),
      startedAt,
      status: "complete",
    };
    this.#repository.mutate(request.idempotencyKey, request, (current) => ({
      ...current,
      evidence: [
        ...current.evidence.filter((item) => item.grantId !== grant.id),
        ...evidence,
      ],
      generations: [...current.generations, result],
      revision: current.revision + 1,
    }));
    return result;
  }

  async health(request: Parameters<ConnectorAdapterV2["health"]>[0]) {
    assertConnectionRequestV2(request);
    const account = this.#account(request.connectionId, true);
    const state = this.#repository.state();
    const grants = state.grants.filter(
      (item) => item.connectionId === account.id && item.status === "active",
    );
    const generations = state.generations.filter(
      (item) =>
        grants.some((grant) => grant.id === item.grantId) &&
        item.status.startsWith("complete"),
    );
    const latest = generations.sort((left, right) =>
      right.completedAt.localeCompare(left.completedAt),
    )[0];
    const health: ConnectorHealthV2 = {
      checkedAt: account.checkedAt,
      connectionId: account.id,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      ...(latest ? { lastSuccessfulSyncAt: latest.completedAt } : {}),
      lifecycle: deriveConnectorLifecycleV2({
        activeGrantCount: grants.length,
        authInProgress: false,
        available: true,
        connectionStatus: account.status,
        eligibleCompleteGenerationCount: generations.length,
        freshness:
          latest &&
          Date.parse(latest.completedAt) >
            this.#now().getTime() - 6 * 60 * 60 * 1_000
            ? "current"
            : latest
              ? "stale"
              : "unknown",
        selectingResources: false,
        syncInProgress: false,
      }),
      provider: "google",
      resourceCount: grants.length,
    };
    return health;
  }

  async revoke(request: Parameters<ConnectorAdapterV2["revoke"]>[0]) {
    assertRevokeRequestV2(request);
    this.#account(request.connectionId, true);
    const now = this.#now().toISOString();
    if (request.target === "account") {
      this.#accounts.mutate(
        `${request.requestId}_principal_authority`,
        request,
        (current) =>
          current.map((item) =>
            item.id === request.connectionId
              ? { ...item, checkedAt: now, status: "revoked" }
              : item,
          ),
      );
      this.#repository.mutate(
        `${request.requestId}_authority`,
        request,
        (current) => ({
          ...current,
          grants: current.grants.map((item) =>
            item.connectionId === request.connectionId &&
            item.status === "active"
              ? { ...item, revokedAt: now, status: "revoked" }
              : item,
          ),
          revision: current.revision + 1,
        }),
      );
      await this.#custody.revokeAccountCredential(request.connectionId);
      return;
    }
    const grant = this.#grant(request.connectionId, request.grantId!, true);
    this.#repository.mutate(
      `${request.requestId}_authority`,
      request,
      (current) => ({
        ...current,
        grants: current.grants.map((item) =>
          item.id === grant.id
            ? { ...item, revokedAt: now, status: "revoked" }
            : item,
        ),
        revision: current.revision + 1,
      }),
    );
    await this.#custody.revokeWorkspaceCredential({
      connectionId: request.connectionId,
      grantId: grant.id,
    });
  }

  async openSource(request: Parameters<ConnectorAdapterV2["openSource"]>[0]) {
    assertOpenSourceRequestV2(request);
    const state = this.#repository.state();
    const item = state.evidence.find(
      (candidate) => candidate.locatorId === request.locatorId,
    );
    if (!item) throw new TypeError("Google source is unavailable.");
    this.#grant(item.connectionId, item.grantId);
    const result: OpenSourceResultV2 = {
      classification: item.classification,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      displayTitle: item.title,
      excerpt: item.content.slice(0, 16_384),
      locatorId: item.locatorId,
      ...(item.safeUrl ? { safeUrl: exactGoogleUrl(item.safeUrl) } : {}),
    };
    return result;
  }

  #account(connectionId: string, includeRevoked = false): AccountConnectionV2 {
    const account = this.#accounts
      .list()
      .find((item) => item.id === connectionId && item.provider === "google");
    if (!account || (!includeRevoked && account.status === "revoked"))
      throw new TypeError("Google connection is unavailable.");
    return account;
  }

  #grant(
    connectionId: string,
    grantId: string,
    includeRevoked = false,
  ): ResourceGrantV2 {
    const grant = this.#repository
      .state()
      .grants.find(
        (item) =>
          item.id === grantId &&
          item.connectionId === connectionId &&
          item.provider === "google",
      );
    if (!grant || (!includeRevoked && grant.status !== "active"))
      throw new TypeError("Google resource grant is unavailable.");
    return grant;
  }
}

/** Stable opaque account identifier; provider identity never crosses to the renderer. */
export function googleConnectionId(providerPrincipalId: string): string {
  const principal = boundedText(providerPrincipalId, 512);
  return `conn_google_${sha256(principal).slice(0, 24)}`;
}

/** Official discrete Google clients. Canonical state sees only normalised records. */
export class GoogleOfficialReadTransportV1 implements GoogleReadTransportV1 {
  readonly #principalAccessToken: (
    connectionId: string,
    scopes: readonly string[],
  ) => Promise<string>;
  readonly #workspaceAccessToken: (
    connectionId: string,
    grantId: string,
    scopes: readonly string[],
  ) => Promise<string>;
  readonly #timeoutMs: number;

  constructor(options: {
    readonly principalAccessToken: (
      connectionId: string,
      scopes: readonly string[],
    ) => Promise<string>;
    readonly workspaceAccessToken: (
      connectionId: string,
      grantId: string,
      scopes: readonly string[],
    ) => Promise<string>;
    readonly timeoutMs?: number;
  }) {
    this.#principalAccessToken = options.principalAccessToken;
    this.#workspaceAccessToken = options.workspaceAccessToken;
    this.#timeoutMs = boundedTimeout(options.timeoutMs ?? 30_000);
  }

  async discoverResources(input: { readonly connectionId: string }) {
    const [driveToken, gmailToken, calendarToken] = await Promise.all([
      this.#principalAccessToken(input.connectionId, [GOOGLE_SCOPES.drive]),
      this.#principalAccessToken(input.connectionId, [GOOGLE_SCOPES.gmail]),
      this.#principalAccessToken(input.connectionId, [GOOGLE_SCOPES.calendar]),
    ]);
    const driveClient = new drive_v3.Drive({
      auth: oauthWithToken(driveToken),
    });
    const gmailClient = new gmail_v1.Gmail({
      auth: oauthWithToken(gmailToken),
    });
    const calendarClient = new calendar_v3.Calendar({
      auth: oauthWithToken(calendarToken),
    });
    const [about, shared, labels, calendars] = await Promise.all([
      driveClient.about.get(
        { fields: "user(displayName,emailAddress,permissionId)" },
        { timeout: this.#timeoutMs },
      ),
      driveClient.drives.list(
        { pageSize: 100, fields: "drives(id,name),nextPageToken" },
        { timeout: this.#timeoutMs },
      ),
      gmailClient.users.labels.list(
        { userId: "me" },
        { timeout: this.#timeoutMs },
      ),
      calendarClient.calendarList.list(
        { maxResults: 250, showDeleted: false },
        { timeout: this.#timeoutMs },
      ),
    ]);
    const result: GoogleResourceDescriptorV1[] = [
      {
        displayName: `${boundedText(about.data.user?.displayName ?? about.data.user?.emailAddress ?? "My Drive", 240)} · My Drive`,
        kind: "google.drive",
        providerResourceId: "root",
      },
    ];
    for (const drive of shared.data.drives ?? []) {
      if (drive.id && drive.name)
        result.push({
          displayName: boundedText(drive.name, 240),
          kind: "google.drive",
          providerResourceId: boundedText(drive.id, 512),
        });
    }
    for (const label of labels.data.labels ?? []) {
      if (label.id && label.name)
        result.push({
          displayName: boundedText(label.name, 240),
          kind: "google.gmail.label",
          providerResourceId: boundedText(label.id, 512),
        });
    }
    for (const calendar of calendars.data.items ?? []) {
      if (calendar.id && calendar.summary)
        result.push({
          displayName: boundedText(calendar.summary, 240),
          kind: "google.calendar",
          providerResourceId: boundedText(calendar.id, 512),
        });
    }
    return result.slice(
      0,
      GOOGLE_CONNECTOR_MANIFEST_V2.limits.maxItemsPerRequest,
    );
  }

  async syncResource(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly kind: GoogleResourceKindV1;
    readonly providerResourceId: string;
  }) {
    if (input.kind === "google.drive") return this.#syncDrive(input);
    if (input.kind === "google.gmail.label") return this.#syncGmail(input);
    return this.#syncCalendar(input);
  }

  async #syncDrive(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly providerResourceId: string;
    readonly signal?: AbortSignal;
  }) {
    const token = await this.#workspaceAccessToken(
      input.connectionId,
      input.grantId,
      [GOOGLE_SCOPES.drive],
    );
    const client = new drive_v3.Drive({ auth: oauthWithToken(token) });
    const response = await client.files.list(
      {
        ...(input.providerResourceId === "root"
          ? {}
          : {
              corpora: "drive",
              driveId: input.providerResourceId,
              includeItemsFromAllDrives: true,
              supportsAllDrives: true,
            }),
        fields:
          "files(id,name,mimeType,modifiedTime,md5Checksum,size,version,webViewLink,trashed),nextPageToken",
        pageSize: 500,
        q: "trashed = false",
      },
      { signal: input.signal, timeout: this.#timeoutMs },
    );
    return (response.data.files ?? [])
      .filter((file) => file.id && file.name && file.mimeType)
      .map((file): GoogleEvidenceItemV1 => ({
        content: stableJson({
          md5Checksum: file.md5Checksum ?? null,
          size: file.size ?? null,
        }),
        id: boundedText(file.id!, 512),
        mimeType: boundedText(file.mimeType!, 240),
        ...(file.modifiedTime ? { modifiedAt: file.modifiedTime } : {}),
        ...(file.webViewLink
          ? { safeUrl: exactGoogleUrl(file.webViewLink) }
          : {}),
        title: boundedText(file.name!, 240),
        version: boundedText(
          file.version ?? file.md5Checksum ?? file.modifiedTime ?? "observed",
          512,
        ),
      }));
  }

  async #syncGmail(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly providerResourceId: string;
    readonly signal?: AbortSignal;
  }) {
    const token = await this.#workspaceAccessToken(
      input.connectionId,
      input.grantId,
      [GOOGLE_SCOPES.gmail],
    );
    const client = new gmail_v1.Gmail({ auth: oauthWithToken(token) });
    const listed = await client.users.messages.list(
      {
        userId: "me",
        labelIds: [input.providerResourceId],
        maxResults: 100,
      },
      { signal: input.signal, timeout: this.#timeoutMs },
    );
    const messages = await Promise.all(
      (listed.data.messages ?? []).slice(0, 100).map((message) =>
        client.users.messages.get(
          {
            userId: "me",
            id: message.id!,
            format: "metadata",
            metadataHeaders: ["From", "To", "Subject", "Date"],
          },
          { signal: input.signal, timeout: this.#timeoutMs },
        ),
      ),
    );
    return messages.map(({ data }): GoogleEvidenceItemV1 => ({
      content: stableJson({
        headers: (data.payload?.headers ?? []).map((header) => ({
          name: header.name,
          value: header.value,
        })),
        snippet: data.snippet ?? "",
      }),
      id: boundedText(data.id!, 512),
      mimeType: "message/rfc822",
      ...(data.internalDate
        ? { modifiedAt: new Date(Number(data.internalDate)).toISOString() }
        : {}),
      title: boundedText(
        data.payload?.headers?.find(
          (header) => header.name?.toLowerCase() === "subject",
        )?.value ?? "Email",
        240,
      ),
      version: boundedText(data.historyId ?? data.id!, 512),
    }));
  }

  async #syncCalendar(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly providerResourceId: string;
    readonly signal?: AbortSignal;
  }) {
    const token = await this.#workspaceAccessToken(
      input.connectionId,
      input.grantId,
      [GOOGLE_SCOPES.calendar],
    );
    const client = new calendar_v3.Calendar({ auth: oauthWithToken(token) });
    const response = await client.events.list(
      {
        calendarId: input.providerResourceId,
        maxResults: 250,
        singleEvents: true,
        showDeleted: false,
        timeMin: new Date(
          Date.now() - 366 * 24 * 60 * 60 * 1_000,
        ).toISOString(),
      },
      { signal: input.signal, timeout: this.#timeoutMs },
    );
    return (response.data.items ?? [])
      .filter((event) => event.id)
      .map((event): GoogleEvidenceItemV1 => ({
        content: stableJson({
          attendees: (event.attendees ?? [])
            .map((attendee) => attendee.email)
            .filter(Boolean),
          description: event.description ?? "",
          end: event.end ?? null,
          location: event.location ?? "",
          start: event.start ?? null,
        }),
        id: boundedText(event.id!, 512),
        mimeType: "application/vnd.google.calendar.event+json",
        ...(event.updated ? { modifiedAt: event.updated } : {}),
        ...(event.htmlLink ? { safeUrl: exactGoogleUrl(event.htmlLink) } : {}),
        title: boundedText(event.summary ?? "Calendar event", 240),
        version: boundedText(event.etag ?? event.updated ?? event.id!, 512),
      }));
  }
}

export function createGoogleOAuthClient(input: {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri?: string;
}): OAuth2Client {
  assertId(input.clientId, "Google public client id");
  let normalizedRedirectUri: string | undefined;
  if (input.redirectUri !== undefined) {
    const redirect = new URL(input.redirectUri);
    if (
      redirect.protocol !== "http:" ||
      redirect.hostname !== "127.0.0.1" ||
      !redirect.port ||
      redirect.username ||
      redirect.password ||
      redirect.search ||
      redirect.hash
    ) {
      throw new TypeError("Google redirect must be an exact loopback URL.");
    }
    normalizedRedirectUri = redirect.toString();
  }
  const normalizedSecret = normaliseOptionalClientSecret(input.clientSecret);
  return new OAuth2Client({
    clientId: input.clientId,
    ...(normalizedSecret ? { clientSecret: normalizedSecret } : {}),
    ...(normalizedRedirectUri ? { redirectUri: normalizedRedirectUri } : {}),
  });
}

function normaliseOptionalClientSecret(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length < 4 ||
    trimmed.length > 512 ||
    /[\s\p{C}]/u.test(trimmed)
  ) {
    throw new TypeError("Google OAuth client secret is invalid.");
  }
  return trimmed;
}

export function createGoogleAuthorisationUrl(input: {
  readonly client: OAuth2Client;
  readonly codeChallenge: string;
  readonly scopes: readonly string[];
  readonly state: string;
}): string {
  if (
    !/^[A-Za-z0-9_-]{43,128}$/u.test(input.codeChallenge) ||
    !/^[A-Za-z0-9_-]{32,256}$/u.test(input.state)
  )
    throw new TypeError("Google PKCE parameters are invalid.");
  const scopes = [...new Set(input.scopes)].sort();
  if (
    scopes.length === 0 ||
    scopes.some(
      (scope) =>
        ![
          ...Object.values(GOOGLE_SCOPES),
          ...Object.values(GOOGLE_WRITE_SCOPES),
        ]
          .flatMap((value) => value.split(" "))
          .includes(scope),
    )
  )
    throw new TypeError("Google OAuth scope is not approved.");
  const result = input.client.generateAuthUrl({
    access_type: "offline",
    code_challenge: input.codeChallenge,
    code_challenge_method: CodeChallengeMethod.S256,
    include_granted_scopes: false,
    prompt: "consent",
    scope: scopes,
    state: input.state,
  });
  const url = new URL(result);
  if (url.protocol !== "https:" || url.hostname !== "accounts.google.com")
    throw new TypeError(
      "Google authorisation URL escaped its approved origin.",
    );
  return url.toString();
}

export interface GoogleCapabilitySummaryV1 {
  readonly canReadGmail: boolean;
  readonly canComposeGmail: boolean;
  readonly canReadDrive: boolean;
  readonly canReadCalendar: boolean;
  readonly canEditCalendarEvents: boolean;
  readonly grantedLabels: readonly string[];
  readonly missingLabels: readonly string[];
}

const GOOGLE_SCOPE_DESCRIPTION_ENTRIES: readonly (readonly [string, string])[] =
  [
    [GOOGLE_SCOPES.gmail, "read Gmail"],
    [GOOGLE_SCOPES.drive, "Drive"],
    [GOOGLE_SCOPES.calendar, "Calendar"],
    [GOOGLE_WRITE_SCOPES.gmailCompose, "manage drafts, send mail"],
    [GOOGLE_WRITE_SCOPES.calendarEvents, "edit calendar events"],
  ];

/** Builds accurate plain-English consent copy from the exact requested scope list. */
export function describeRequestedGoogleScopes(
  requestedScopes: readonly string[],
): string {
  const scopeSet = new Set(
    requestedScopes.flatMap((value) => value.split(/\s+/u).filter(Boolean)),
  );
  const readParts: string[] = [];
  if (scopeSet.has(GOOGLE_SCOPES.gmail)) readParts.push("Gmail");
  if (scopeSet.has(GOOGLE_SCOPES.drive)) readParts.push("Drive");
  if (scopeSet.has(GOOGLE_SCOPES.calendar)) readParts.push("Calendar");

  const clauses: string[] = [];
  if (readParts.length > 0) {
    clauses.push(`read ${joinOxfordFree(readParts)}`);
  }
  if (scopeSet.has(GOOGLE_WRITE_SCOPES.gmailCompose)) {
    clauses.push("manage drafts", "send mail");
  }
  if (scopeSet.has(GOOGLE_WRITE_SCOPES.calendarEvents)) {
    clauses.push("edit calendar events");
  }
  if (clauses.length === 0) {
    return "Google will ask which access to allow. You can decline permissions. Teyrin checks your approval settings before it takes an action.";
  }
  return `Google will ask which access to allow. Teyrin requests permission to ${joinOxfordFree(clauses)}. You can decline permissions. Teyrin checks your approval settings before it takes an action.`;
}

/** Summarises granted and missing Workspace capabilities after an OAuth callback. */
export function summarizeGrantedGoogleCapabilities(
  grantedScopes: readonly string[],
): GoogleCapabilitySummaryV1 {
  const granted = new Set(
    grantedScopes.flatMap((value) => value.split(/\s+/u).filter(Boolean)),
  );
  const grantedLabels: string[] = [];
  const missingLabels: string[] = [];
  for (const [scope, label] of GOOGLE_SCOPE_DESCRIPTION_ENTRIES) {
    const humanLabel =
      label === "Drive"
        ? "read Google Drive"
        : label === "Calendar"
          ? "read Google Calendar"
          : label;
    if (granted.has(scope)) grantedLabels.push(humanLabel);
    else missingLabels.push(humanLabel);
  }
  return {
    canReadGmail: granted.has(GOOGLE_SCOPES.gmail),
    canComposeGmail: granted.has(GOOGLE_WRITE_SCOPES.gmailCompose),
    canReadDrive: granted.has(GOOGLE_SCOPES.drive),
    canReadCalendar: granted.has(GOOGLE_SCOPES.calendar),
    canEditCalendarEvents: granted.has(GOOGLE_WRITE_SCOPES.calendarEvents),
    grantedLabels,
    missingLabels,
  };
}

function joinOxfordFree(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function oauthWithToken(accessToken: string): OAuth2Client {
  if (!accessToken || accessToken.length > 8_192 || /\s/u.test(accessToken))
    throw new TypeError("Google access token is invalid.");
  const client = new OAuth2Client();
  client.setCredentials({ access_token: accessToken });
  return client;
}

function emptyState(): GoogleRepositoryStateV1 {
  return {
    evidence: [],
    generations: [],
    grants: [],
    revision: 0,
  };
}

function cloneState(state: GoogleRepositoryStateV1): GoogleRepositoryStateV1 {
  return structuredClone(state);
}

function readMethod(kind: GoogleResourceKindV1): string {
  return kind === "google.drive"
    ? "google.drive.files.read"
    : kind === "google.gmail.label"
      ? "google.gmail.messages.read"
      : "google.calendar.events.read";
}

function resourceOptionId(
  connectionId: string,
  kind: GoogleResourceKindV1,
  providerResourceId: string,
): string {
  return boundedId(
    "option_google",
    `${connectionId}:${kind}:${providerResourceId}`,
  );
}

function boundedId(prefix: string, value: string): string {
  return `${prefix}_${sha256(value).slice(0, 32)}`;
}

function exactGoogleUrl(value: string): string {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname !== host ||
    !(host === "google.com" || host.endsWith(".google.com"))
  )
    throw new TypeError("Google source URL is invalid.");
  return url.toString();
}

function boundedText(value: string, maximum: number): string {
  const result = value.trim();
  if (!result || result.length > maximum || /\p{C}/u.test(result))
    throw new TypeError("Google text exceeds its boundary.");
  return result;
}

function assertId(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(value))
    throw new TypeError(`${label} is invalid.`);
}

function boundedTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 120_000) {
    throw new TypeError("Google request timeout is invalid.");
  }
  return value;
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach((entry) =>
      deepFreeze(entry),
    );
    Object.freeze(value);
  }
  return value;
}
