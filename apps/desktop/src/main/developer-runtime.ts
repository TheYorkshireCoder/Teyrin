import { safeStorage } from "electron";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  CanonicalScopeV2,
  DeveloperGitHubDiscoveryCacheV1,
  ConnectionProfileV1,
  ConnectorManifestV2,
  DeveloperConnectionStatusV1,
  GitHubConnectionReconciliationJournalEntryV1,
  GitHubConnectionReconciliationPhaseV1,
  DeveloperWorkspaceViewV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type {
  CloudflareConnector as CloudflareConnectorType,
  CloudflareDevelopmentRuntime as CloudflareDevelopmentRuntimeType,
} from "@teyrin/cloudflare-connector" with { "resolution-mode": "import" };
import type {
  DeveloperIntelligenceRepository,
  DeveloperStorageCompactionReportV1,
  buildDeveloperWorkspaceViewV1,
  projectDeveloperConnectorStateV2,
} from "@teyrin/developer-intelligence" with { "resolution-mode": "import" };
import type {
  GitHubConnector as GitHubConnectorType,
  GitHubDevelopmentRuntime as GitHubDevelopmentRuntimeType,
} from "@teyrin/github-connector" with { "resolution-mode": "import" };
import type {
  LocalStateFreelistStats,
  LocalStateStore,
  LocalStateVacuumIfBloatedOptions,
  LocalStateVacuumIfBloatedReport,
} from "@teyrin/local-state" with {
  "resolution-mode": "import",
};
import type {
  NotionConnector as NotionConnectorType,
  NotionDevelopmentRuntime as NotionDevelopmentRuntimeType,
} from "@teyrin/notion-connector" with { "resolution-mode": "import" };
import type {
  SentryConnector as SentryConnectorType,
  SentryDevelopmentRuntime as SentryDevelopmentRuntimeType,
} from "@teyrin/sentry-connector" with { "resolution-mode": "import" };
import type {
  SupabaseConnector as SupabaseConnectorType,
  SupabaseDevelopmentRuntime as SupabaseDevelopmentRuntimeType,
} from "@teyrin/supabase-connector" with { "resolution-mode": "import" };

import type { CloudConnectorOAuthBundleV1 } from "./cloud-connector-promotion.js";
import { getDesktopCloudConnectorTokenAuthority } from "./cloud-connector-token-vault.js";
import {
  CloudflareCustody,
  GitHubCustody,
  NotionCustody,
  SentryCustody,
  SupabaseCustody,
} from "./credential-custody.js";
import {
  safeConnectorStoreState,
  type DeveloperConnectorStoreStateV1,
} from "./connector-store-state.js";
import {
  createDeveloperMutationIdempotencyKey,
  createDeveloperRecoveryIdempotencyKey,
} from "./developer-idempotency.js";
import {
  requiresGitHubInstallationFollowUp,
  type GitHubRepositoryRecoveryV1,
} from "./github-installation-follow-up.js";
import {
  safeGitHubIdentifierFingerprint,
  serialiseSafeGitHubConnectionDiagnosis,
  type DeveloperGitHubRepositoryStateV1,
  type DeveloperGitHubStateV1,
  type GitHubDiscoveryStateV1,
} from "./github-connection-diagnostics.js";

export type { GitHubRepositoryRecoveryV1 } from "./github-installation-follow-up.js";

export interface DeveloperRepositoryOptionV1 {
  readonly connectionId: string;
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly private: boolean;
  readonly providerRepositoryId: string;
}

/** One connected app, described for the owner's other computers. */
export interface DeveloperConnectionForOthersV1 {
  readonly connectionId: string;
  readonly details?: Readonly<Record<string, string | readonly string[]>>;
  readonly displayIdentity?: string;
  /** Left out when the sign-in renews itself. */
  readonly key?: string;
  readonly provider: string;
  readonly unreadable?: true;
}

export interface DeveloperDesktopStateV1 {
  readonly github: DeveloperGitHubStateV1;
  readonly githubRepositories: readonly DeveloperRepositoryOptionV1[];
  readonly view: DeveloperWorkspaceViewV1;
}

export interface GitHubObsoleteCredentialCleanupPlanV1 {
  readonly canonicalConnectionId: string;
  readonly eligible: boolean;
  readonly journalId: string;
  readonly obsoleteConnectionIds: readonly string[];
  readonly reason:
    | "canonical_authority_incomplete"
    | "fresh_evidence_incomplete"
    | "old_profiles_not_revoked"
    | "ready";
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const GITHUB_DISCOVERY_CACHE_TTL_MS = 15 * 60 * 1_000;
const BACKGROUND_SYNC_INTERVAL_MS = 60 * 60 * 1_000;
const BACKGROUND_SYNC_FRESHNESS_MS = 60 * 60 * 1_000;
const STARTUP_COMPACTION_DELAY_MS = 10_000;

function githubRepositorySetDigest(
  repositories: readonly DeveloperRepositoryOptionV1[],
): string {
  const canonical = [...repositories]
    .map((repository) => ({ ...repository }))
    .sort(
      (left, right) =>
        compareCodePoints(
          left.providerRepositoryId,
          right.providerRepositoryId,
        ) || compareCodePoints(left.fullName, right.fullName),
    );
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

function assertRuntimeSignal(
  signal: AbortSignal | undefined,
  stage: string,
): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException(
        "The development operation was cancelled while " + stage + ".",
        "AbortError",
      );
}

export class DeveloperDesktopRuntime {
  readonly #cloudflareConnector: CloudflareConnectorType;
  readonly #cloudflareRuntime: CloudflareDevelopmentRuntimeType;
  readonly #githubConnector: GitHubConnectorType;
  readonly #githubConnectionMayAttemptDiscovery: (
    status: DeveloperConnectionStatusV1,
  ) => boolean;
  readonly #githubConnectionMayResolveReadAuthority: (
    status: DeveloperConnectionStatusV1,
  ) => boolean;
  readonly #githubRuntime: GitHubDevelopmentRuntimeType;
  readonly #repository: DeveloperIntelligenceRepository;
  readonly #scope: CanonicalScopeV2;
  readonly #store: LocalStateStore;
  readonly #notionConnector: NotionConnectorType;
  readonly #notionRuntime: NotionDevelopmentRuntimeType;
  readonly #sentryConnector: SentryConnectorType;
  readonly #sentryRuntime: SentryDevelopmentRuntimeType;
  readonly #supabaseConnector: SupabaseConnectorType;
  readonly #supabaseRuntime: SupabaseDevelopmentRuntimeType;
  readonly #custody: {
    readonly cloudflare: CloudflareCustody;
    readonly github: GitHubCustody;
    readonly notion: NotionCustody;
    readonly sentry: SentryCustody;
    readonly supabase: SupabaseCustody;
  };
  readonly #buildView: typeof buildDeveloperWorkspaceViewV1;
  readonly #connectorManifests: readonly ConnectorManifestV2[];
  readonly #projectConnectorState: typeof projectDeveloperConnectorStateV2;
  #backgroundSync: Promise<void> | undefined;
  #backgroundTimer: ReturnType<typeof setInterval> | undefined;
  #startupCompactionTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #githubRepositoryRefreshes = new Map<
    string,
    Promise<readonly DeveloperRepositoryOptionV1[]>
  >();
  #githubRepositorySnapshot: readonly DeveloperRepositoryOptionV1[] | undefined;
  #githubDiscoveryCache: DeveloperGitHubDiscoveryCacheV1 | undefined;
  #githubDiscoveryConnectionId: string | undefined;
  #githubRepositoryFailure: string | undefined;
  #githubRepositoryRecovery: GitHubRepositoryRecoveryV1 | undefined;
  #githubDiscoverySnapshot:
    | {
        readonly checkedAt: string;
        readonly exposedRepositoryCount: number;
        readonly installationCount: number;
        readonly repositoriesPerInstallation: readonly {
          readonly installationFingerprint: string;
          readonly repositoryCount: number;
        }[];
      }
    | undefined;
  readonly #githubResourceFailures = new Map<
    string,
    "identity" | "installation" | "permission" | "projection" | "sync"
  >();

  private constructor(dependencies: {
    readonly buildView: typeof buildDeveloperWorkspaceViewV1;
    readonly cloudflareConnector: CloudflareConnectorType;
    readonly cloudflareRuntime: CloudflareDevelopmentRuntimeType;
    readonly connectorManifests: readonly ConnectorManifestV2[];
    readonly githubConnector: GitHubConnectorType;
    readonly githubConnectionMayAttemptDiscovery: (
      status: DeveloperConnectionStatusV1,
    ) => boolean;
    readonly githubConnectionMayResolveReadAuthority: (
      status: DeveloperConnectionStatusV1,
    ) => boolean;
    readonly githubRuntime: GitHubDevelopmentRuntimeType;
    readonly repository: DeveloperIntelligenceRepository;
    readonly scope: CanonicalScopeV2;
    readonly store: LocalStateStore;
    readonly projectConnectorState: typeof projectDeveloperConnectorStateV2;
    readonly notionConnector: NotionConnectorType;
    readonly notionRuntime: NotionDevelopmentRuntimeType;
    readonly sentryConnector: SentryConnectorType;
    readonly sentryRuntime: SentryDevelopmentRuntimeType;
    readonly supabaseConnector: SupabaseConnectorType;
    readonly supabaseRuntime: SupabaseDevelopmentRuntimeType;
    readonly custody: {
      readonly cloudflare: CloudflareCustody;
      readonly github: GitHubCustody;
      readonly notion: NotionCustody;
      readonly sentry: SentryCustody;
      readonly supabase: SupabaseCustody;
    };
  }) {
    this.#buildView = dependencies.buildView;
    this.#cloudflareConnector = dependencies.cloudflareConnector;
    this.#cloudflareRuntime = dependencies.cloudflareRuntime;
    this.#connectorManifests = [...dependencies.connectorManifests];
    this.#githubConnector = dependencies.githubConnector;
    this.#githubConnectionMayAttemptDiscovery =
      dependencies.githubConnectionMayAttemptDiscovery;
    this.#githubConnectionMayResolveReadAuthority =
      dependencies.githubConnectionMayResolveReadAuthority;
    this.#githubRuntime = dependencies.githubRuntime;
    this.#repository = dependencies.repository;
    this.#projectConnectorState = dependencies.projectConnectorState;
    this.#scope = { ...dependencies.scope };
    this.#store = dependencies.store;
    this.#notionConnector = dependencies.notionConnector;
    this.#notionRuntime = dependencies.notionRuntime;
    this.#sentryConnector = dependencies.sentryConnector;
    this.#sentryRuntime = dependencies.sentryRuntime;
    this.#supabaseConnector = dependencies.supabaseConnector;
    this.#supabaseRuntime = dependencies.supabaseRuntime;
    this.#custody = dependencies.custody;
  }

  static async create(
    userDataDirectory: string,
    scope: CanonicalScopeV2,
  ): Promise<DeveloperDesktopRuntime> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure storage is unavailable for developer evidence.");
    }
    const [
      {
        CLOUDFLARE_CAPABILITY_MANIFEST_V1,
        CLOUDFLARE_CONNECTOR_MANIFEST_V2,
        CloudflareConnector,
        CloudflareDevelopmentRuntime,
      },
      {
        DeveloperIntelligenceRepository,
        MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
        buildDeveloperWorkspaceViewV1,
        createDeveloperConnectorManifestV2,
        projectDeveloperConnectorStateV2,
      },
      {
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
        GitHubConnector,
        GitHubDevelopmentRuntime,
        createGitHubConnectorManifestV2,
      },
      {
        githubConnectionMayAttemptDiscoveryV1,
        githubConnectionMayResolveReadAuthorityV1,
      },
      { LocalStateStore },
      {
        EncryptedFileCloudflareSecretBroker,
        EncryptedFileGitHubSecretBroker,
        EncryptedFileNotionSecretBroker,
        EncryptedFileSentrySecretBroker,
        EncryptedFileSupabaseSecretBroker,
      },
      {
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1,
        SENTRY_CONNECTOR_MANIFEST_V2,
        SentryConnector,
        SentryDevelopmentRuntime,
      },
      {
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1,
        NOTION_CONNECTOR_MANIFEST_V2,
        NotionConnector,
        NotionDevelopmentRuntime,
      },
      {
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1,
        SUPABASE_CONNECTOR_MANIFEST_V2,
        SupabaseConnector,
        SupabaseDevelopmentRuntime,
      },
    ] = await Promise.all([
      import("@teyrin/cloudflare-connector"),
      import("@teyrin/developer-intelligence"),
      import("@teyrin/github-connector"),
      import("@teyrin/contracts"),
      import("@teyrin/local-state"),
      import("@teyrin/secret-broker"),
      import("@teyrin/sentry-connector"),
      import("@teyrin/notion-connector"),
      import("@teyrin/supabase-connector"),
    ]);
    // Account-level, not per workspace. Connections belong to the person who
    // made them; workspaces layer their grants on top. Keeping the store under
    // a workspace meant every workspace needed its own sign-in and built up its
    // own credentials for the same account.
    const secureDirectory = join(
      userDataDirectory,
      "secure",
      "account",
      "development",
    );
    // Credentials stay per workspace even though the connection record does
    // not. A workspace holding a re-wrapped copy is the isolation boundary;
    // sharing one vault across workspaces would remove it.
    const workspaceDirectory = join(
      userDataDirectory,
      "secure",
      "workspaces",
      scope.workspaceId,
      "development",
    );
    await mkdir(secureDirectory, { recursive: true });
    await mkdir(workspaceDirectory, { recursive: true });
    const store = new LocalStateStore({
      databasePath: join(secureDirectory, "developer-intelligence.sqlite"),
      keyProvider: await createDeveloperKeyProvider(
        join(secureDirectory, "developer-intelligence-key.enc"),
      ),
      // Stable across workspaces: the derivation key is part of how rows are
      // addressed, so a per-workspace value would make account rows written by
      // one workspace unreadable by another.
      profileId: `developer-${scope.tenantId}-${scope.userId}`,
    });
    const repository = new DeveloperIntelligenceRepository({
      manifests: [
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1,
        SUPABASE_DEVELOPER_CAPABILITY_MANIFEST_V1,
        CLOUDFLARE_CAPABILITY_MANIFEST_V1,
        MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
        SENTRY_DEVELOPER_CAPABILITY_MANIFEST_V1,
        NOTION_DEVELOPER_CAPABILITY_MANIFEST_V1,
      ],
      scope,
      store,
    });
    const connectorManifests: readonly ConnectorManifestV2[] = [
      createGitHubConnectorManifestV2(GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1),
      SUPABASE_CONNECTOR_MANIFEST_V2,
      CLOUDFLARE_CONNECTOR_MANIFEST_V2,
      createDeveloperConnectorManifestV2(
        MICROSOFT_DEVELOPER_CAPABILITY_MANIFEST_V1,
        {
          authModes: ["delegated_pkce"],
          normalizerVersion: "microsoft_normalizer_v2",
          reviewedAt: "2026-08-20T00:00:00.000Z",
          transport: "fixed_https",
        },
      ),
      SENTRY_CONNECTOR_MANIFEST_V2,
      NOTION_CONNECTOR_MANIFEST_V2,
    ];
    const encryption = {
      available: () => safeStorage.isEncryptionAvailable(),
      decrypt: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
      encrypt: (plaintext: string) => safeStorage.encryptString(plaintext),
    };
    // Connect once, re-wrap per grant (ADR-0033 as amended). The account vault
    // holds the authoritative credential; the workspace vault holds a copy
    // sealed to this workspace, written only when a grant is made.
    const accountBinding = `${scope.tenantId}:${scope.userId}`;
    const workspaceBinding = `${accountBinding}:${scope.workspaceId}`;
    const accountDirectory = join(
      userDataDirectory,
      "secure",
      "account",
      "credentials",
    );
    const vault = <T>(
      make: (options: {
        readonly binding: string;
        readonly directory: string;
        readonly encryption: typeof encryption;
      }) => T,
      provider: string,
    ): { readonly account: T; readonly workspace: T } => ({
      account: make({
        binding: accountBinding,
        directory: join(accountDirectory, provider),
        encryption,
      }),
      workspace: make({
        binding: workspaceBinding,
        directory: join(workspaceDirectory, "credentials", provider),
        encryption,
      }),
    });

    const githubCustody = new GitHubCustody(
      vault(
        (options) => new EncryptedFileGitHubSecretBroker(options),
        "github",
      ),
      getDesktopCloudConnectorTokenAuthority(),
    );
    const supabaseCustody = new SupabaseCustody(
      vault(
        (options) => new EncryptedFileSupabaseSecretBroker(options),
        "supabase",
      ),
    );
    const sentryCustody = new SentryCustody(
      vault(
        (options) => new EncryptedFileSentrySecretBroker(options),
        "sentry",
      ),
    );
    const notionCustody = new NotionCustody(
      vault(
        (options) => new EncryptedFileNotionSecretBroker(options),
        "notion",
      ),
    );
    const cloudflareCustody = new CloudflareCustody(
      vault(
        (options) => new EncryptedFileCloudflareSecretBroker(options),
        "cloudflare",
      ),
    );
    const githubConnector = new GitHubConnector({
      scope,
      secretBroker: githubCustody,
    });
    const supabaseConnector = new SupabaseConnector({
      scope,
      secretBroker: supabaseCustody,
    });
    const cloudflareConnector = new CloudflareConnector({
      scope,
      secretBroker: cloudflareCustody,
    });
    const sentryConnector = new SentryConnector({
      scope,
      secretBroker: sentryCustody,
    });
    const notionConnector = new NotionConnector({
      scope,
      secretBroker: notionCustody,
    });
    const runtime = new DeveloperDesktopRuntime({
      buildView: buildDeveloperWorkspaceViewV1,
      custody: {
        cloudflare: cloudflareCustody,
        github: githubCustody,
        notion: notionCustody,
        sentry: sentryCustody,
        supabase: supabaseCustody,
      },
      cloudflareConnector,
      cloudflareRuntime: new CloudflareDevelopmentRuntime({
        connector: cloudflareConnector,
        repository,
      }),
      connectorManifests,
      githubConnector,
      githubConnectionMayAttemptDiscovery:
        githubConnectionMayAttemptDiscoveryV1,
      githubConnectionMayResolveReadAuthority:
        githubConnectionMayResolveReadAuthorityV1,
      githubRuntime: new GitHubDevelopmentRuntime({
        connector: githubConnector,
        repository,
      }),
      notionConnector,
      notionRuntime: new NotionDevelopmentRuntime({
        connector: notionConnector,
        repository,
      }),
      repository,
      projectConnectorState: projectDeveloperConnectorStateV2,
      scope,
      sentryConnector,
      sentryRuntime: new SentryDevelopmentRuntime({
        connector: sentryConnector,
        repository,
      }),
      store,
      supabaseConnector,
      supabaseRuntime: new SupabaseDevelopmentRuntime({
        connector: supabaseConnector,
        repository,
      }),
    });
    // Startup must be usable before any provider request completes. The
    // first state read is cache/local-only; authority reconciliation and
    // projection repair continue in the background and update the next read.
    queueMicrotask(() => {
      void runtime.#runBackgroundMaintenance();
    });
    runtime.#scheduleStartupCompaction();
    return runtime;
  }

  /**
   * Schedules a one-time deferred storage compaction pass shortly after startup
   * so retired snapshots and bloated SQLite free pages (e.g. a 905 MB file)
   * are reclaimed on disk without blocking app launch. Unref'd and cancelled
   * cleanly on `close()`.
   */
  #scheduleStartupCompaction(): void {
    if (this.#closed || this.#startupCompactionTimer) return;
    this.#startupCompactionTimer = setTimeout(() => {
      this.#startupCompactionTimer = undefined;
      if (this.#closed) return;
      const runCompaction = (): void => {
        if (this.#closed) return;
        try {
          this.#repository.pruneAndCheckpoint({ vacuum: false });
        } catch {
          // Best-effort compaction must never crash an active session.
        }
        if (this.#closed) return;
        try {
          this.#store.vacuumIfBloated();
        } catch {
          // Best-effort VACUUM must never crash an active session.
        }
      };
      const inFlight = this.#backgroundSync;
      if (inFlight) {
        void inFlight.finally(() => {
          runCompaction();
        });
      } else {
        runCompaction();
      }
    }, STARTUP_COMPACTION_DELAY_MS);
    this.#startupCompactionTimer.unref();
  }

  async #runBackgroundMaintenance(): Promise<void> {
    if (this.#closed || this.#backgroundSync) return;
    const operation = (async () => {
      try {
        const reconciliation =
          this.#repository.getEvidenceWorkingSetReconciliationV1();
        if (!reconciliation || reconciliation.status !== "completed") {
          this.#repository.reconcileEvidenceWorkingSetV1();
        }
      } catch {
        // Evidence reconciliation is fail-closed and retryable on the next
        // startup; it must not make the first state read unavailable.
      }
      if (this.#closed) return;
      try {
        await this.reconcileGitHubConnections();
        await this.repairGitHubWorkspaceProjections({ skipFreshSync: true });
        await this.#githubRepositoryOptions(undefined, true);
      } catch {
        this.#githubRepositoryFailure =
          "GitHub connection maintenance needs attention. Existing local state remains available.";
      }
      if (!this.#closed) {
        this.#store.checkpointWal("TRUNCATE");
      }
    })();
    this.#backgroundSync = operation;
    try {
      await operation;
    } finally {
      if (this.#backgroundSync === operation) this.#backgroundSync = undefined;
    }
  }

  /**
   * Reconciles duplicate historical rows for the same stable GitHub principal.
   *
   * Replacement credential, authority, projection and evidence are committed
   * under a versioned hash-chained journal. Canonical authority is revoked
   * before obsolete credentials are deleted; an interrupted cleanup remains
   * pending and is retried without reviving the old profiles.
   */
  async reconcileGitHubConnections(): Promise<void> {
    this.#assertOpen();
    const [
      {
        GITHUB_CONNECTION_RECONCILIATION_PHASES_V1,
        GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
      },
      { githubConnectionReconciliationEntryHashV1 },
    ] = await Promise.all([
      import("@teyrin/contracts"),
      import("@teyrin/developer-intelligence"),
    ]);
    const allGrants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository",
      );
    type Candidate = {
      profile: ConnectionProfileV1;
      principalId?: string;
      projection: boolean;
      usableCredential: boolean;
      verifiedDisplayIdentity?: string;
    };
    const candidates: Candidate[] = [];

    for (const initial of this.#repository
      .listConnections()
      .filter((profile) => profile.provider === "github")) {
      let profile = initial;
      let principalId = profile.providerPrincipalId;
      let usableCredential = false;
      let verifiedDisplayIdentity: string | undefined;
      if (profile.status !== "revoked") {
        try {
          const verified =
            await this.#githubConnector.verifyConnectionPrincipal(profile);
          if (
            principalId !== undefined &&
            principalId !== verified.providerPrincipalId
          ) {
            for (const grant of allGrants.filter(
              (item) =>
                item.connectionId === profile.id && item.status === "active",
            )) {
              this.#githubResourceFailures.set(grant.id, "identity");
            }
          } else {
            principalId = verified.providerPrincipalId;
            verifiedDisplayIdentity = verified.displayIdentity;
            usableCredential = true;
            if (profile.providerPrincipalId === undefined) {
              profile = this.#repository.bindLegacyGitHubProviderPrincipal(
                profile.id,
                verified.providerPrincipalId,
                verified.displayIdentity,
                new Date().toISOString(),
                createDeveloperMutationIdempotencyKey(
                  "github_principal_migration",
                ),
              );
            }
          }
        } catch {
          // A stale credential may still be grouped by already-durable identity
          // proof. It cannot become the replacement credential source.
        }
      }
      if (principalId === undefined) {
        for (const grant of allGrants.filter(
          (item) =>
            item.connectionId === profile.id && item.status === "active",
        )) {
          try {
            principalId = this.#repository.legacyGitHubPrincipalProof(
              profile.id,
              grant.id,
              new Date(),
            ).providerPrincipalId;
            break;
          } catch {
            // Another exact grant may still carry current principal proof.
          }
        }
      }
      let projection = false;
      if (profile.status !== "revoked") {
        try {
          projection = await this.#custody.github.hasWorkspaceProjection(
            profile.id,
          );
        } catch {
          projection = false;
        }
      }
      candidates.push({
        profile,
        ...(principalId ? { principalId } : {}),
        projection,
        usableCredential,
        ...(verifiedDisplayIdentity ? { verifiedDisplayIdentity } : {}),
      });
    }

    const groups = new Map<string, Candidate[]>();
    for (const candidate of candidates) {
      if (!candidate.principalId) continue;
      const group = groups.get(candidate.principalId) ?? [];
      group.push(candidate);
      groups.set(candidate.principalId, group);
    }

    for (const [providerPrincipalId, group] of groups) {
      if (group.length < 2) continue;
      const connectionIds = group
        .map((candidate) => candidate.profile.id)
        .sort((left, right) => left.localeCompare(right));
      const journalId =
        "github_reconcile_" +
        safeGitHubIdentifierFingerprint(
          `${providerPrincipalId}:${connectionIds.join(":")}`,
        ).slice(0, 32);
      let journal =
        this.#repository.githubConnectionReconciliationStatus(journalId);
      const activeCandidates = group.filter(
        (candidate) => candidate.profile.status !== "revoked",
      );
      const canonical =
        (journal
          ? activeCandidates.find(
              (candidate) =>
                candidate.profile.id === journal?.canonicalConnectionId,
            )
          : undefined) ??
        activeCandidates.slice().sort((left, right) => {
          const leftGrants = allGrants.filter(
            (grant) =>
              grant.connectionId === left.profile.id &&
              grant.status === "active",
          ).length;
          const rightGrants = allGrants.filter(
            (grant) =>
              grant.connectionId === right.profile.id &&
              grant.status === "active",
          ).length;
          return (
            Number(right.profile.providerPrincipalId === providerPrincipalId) -
              Number(
                left.profile.providerPrincipalId === providerPrincipalId,
              ) ||
            rightGrants - leftGrants ||
            Number(right.projection) - Number(left.projection) ||
            Number(right.usableCredential) - Number(left.usableCredential) ||
            right.profile.checkedAt.localeCompare(left.profile.checkedAt) ||
            left.profile.id.localeCompare(right.profile.id)
          );
        })[0];
      if (!canonical) continue;

      const appendPhase = (
        phase: GitHubConnectionReconciliationPhaseV1,
      ): GitHubConnectionReconciliationJournalEntryV1 => {
        const current =
          this.#repository.githubConnectionReconciliationStatus(journalId);
        const currentIndex = current
          ? GITHUB_CONNECTION_RECONCILIATION_PHASES_V1.indexOf(current.phase)
          : -1;
        const requestedIndex =
          GITHUB_CONNECTION_RECONCILIATION_PHASES_V1.indexOf(phase);
        if (current && currentIndex >= requestedIndex) return current;
        if (requestedIndex !== currentIndex + 1) {
          throw new TypeError(
            "GitHub reconciliation attempted a non-sequential phase.",
          );
        }
        const unsigned = {
          canonicalConnectionId: canonical.profile.id,
          connectionIds,
          contractVersion: GITHUB_CONNECTION_RECONCILIATION_V1_CONTRACT_VERSION,
          journalId,
          occurredAt: new Date().toISOString(),
          phase,
          ...(current ? { previousEntryHash: current.entryHash } : {}),
          provider: "github" as const,
          providerPrincipalId,
          scope: { ...this.#scope },
        };
        const entry: GitHubConnectionReconciliationJournalEntryV1 = {
          ...unsigned,
          entryHash: githubConnectionReconciliationEntryHashV1(unsigned),
        };
        return this.#repository.appendGitHubConnectionReconciliationEntry(
          entry,
          `${journalId}_${phase}`,
        );
      };
      const hasReached = (
        phase: GitHubConnectionReconciliationPhaseV1,
      ): boolean => {
        const current =
          this.#repository.githubConnectionReconciliationStatus(journalId);
        return (
          current !== undefined &&
          GITHUB_CONNECTION_RECONCILIATION_PHASES_V1.indexOf(current.phase) >=
            GITHUB_CONNECTION_RECONCILIATION_PHASES_V1.indexOf(phase)
        );
      };

      if (!journal) journal = appendPhase("planned");

      if (!hasReached("credential_ready")) {
        try {
          const credentialSource = group
            .filter(
              (candidate) =>
                candidate.usableCredential &&
                candidate.profile.status !== "revoked" &&
                (candidate.profile.id === canonical.profile.id ||
                  candidate.profile.authType === "oauth_device" ||
                  candidate.profile.authType === canonical.profile.authType),
            )
            .sort(
              (left, right) =>
                Number(right.profile.authType === "oauth_device") -
                  Number(left.profile.authType === "oauth_device") ||
                Number(right.profile.id === canonical.profile.id) -
                  Number(left.profile.id === canonical.profile.id) ||
                right.profile.checkedAt.localeCompare(left.profile.checkedAt),
            )[0];
          if (!credentialSource) {
            for (const grant of allGrants.filter(
              (item) =>
                item.connectionId === canonical.profile.id &&
                item.status === "active",
            )) {
              this.#githubResourceFailures.set(grant.id, "identity");
            }
            continue;
          }
          await this.#custody.github.stageAccountCredential(
            credentialSource.profile.id,
            canonical.profile.id,
          );
          const verified =
            await this.#githubConnector.verifyConnectionPrincipal(
              canonical.profile,
            );
          if (verified.providerPrincipalId !== providerPrincipalId) {
            throw new TypeError(
              "Staged GitHub credential changed the canonical principal.",
            );
          }
          const current = this.#repository
            .listConnections()
            .find((profile) => profile.id === canonical.profile.id);
          if (!current) {
            throw new TypeError("Canonical GitHub connection disappeared.");
          }
          const replacement: ConnectionProfileV1 = {
            ...current,
            authType: credentialSource.profile.authType,
            checkedAt: new Date().toISOString(),
            displayIdentity: verified.displayIdentity,
            providerPrincipalId,
            status: "connected",
          };
          if (credentialSource.profile.authType === "oauth_device") {
            this.#repository.reauthoriseGitHubConnection(
              replacement,
              `${journalId}_credential_profile`,
            );
          } else if (
            current.authType === credentialSource.profile.authType &&
            (current.status !== "connected" ||
              current.displayIdentity !== verified.displayIdentity)
          ) {
            this.#repository.upsertConnection(
              replacement,
              `${journalId}_credential_profile`,
            );
          }
          appendPhase("credential_ready");
        } catch {
          for (const grant of allGrants.filter(
            (item) =>
              item.connectionId === canonical.profile.id &&
              item.status === "active",
          )) {
            this.#githubResourceFailures.set(grant.id, "identity");
          }
          continue;
        }
      }

      if (!hasReached("authority_committed")) {
        const obsoleteIds = new Set(
          connectionIds.filter((id) => id !== canonical.profile.id),
        );
        let authorityCommitted = true;
        for (const oldGrant of this.#repository
          .listGrants()
          .filter(
            (grant) =>
              grant.provider === "github" &&
              grant.resourceKind === "github_repository" &&
              grant.status === "active" &&
              obsoleteIds.has(grant.connectionId),
          )) {
          let replacementGrant = this.#repository
            .listGrants()
            .find(
              (grant) =>
                grant.connectionId === canonical.profile.id &&
                grant.provider === "github" &&
                grant.providerResourceId === oldGrant.providerResourceId &&
                grant.resourceKind === "github_repository" &&
                grant.status === "active",
            );
          try {
            if (!replacementGrant) {
              replacementGrant = await this.#githubRuntime.grantRepository({
                classificationCeiling: oldGrant.classificationCeiling,
                connectionId: canonical.profile.id,
                idempotencyKey: `${journalId}_grant_${safeGitHubIdentifierFingerprint(
                  oldGrant.providerResourceId,
                ).slice(0, 16)}`,
                providerRepositoryId: oldGrant.providerResourceId,
                selectors: oldGrant.selectors,
              });
            }
            await this.#custody.github.projectToWorkspace(canonical.profile.id);
            this.#repository.resolveReadAuthority(
              {
                connectionId: canonical.profile.id,
                grantId: replacementGrant.id,
                method: "github.repository.snapshot",
              },
              new Date(),
            );
          } catch {
            authorityCommitted = false;
            this.#githubResourceFailures.set(
              replacementGrant?.id ?? oldGrant.id,
              "permission",
            );
          }
        }
        if (!authorityCommitted) continue;
        appendPhase("authority_committed");
      }

      const canonicalGrants = () =>
        this.#repository
          .listGrants()
          .filter(
            (item) =>
              item.connectionId === canonical.profile.id &&
              item.provider === "github" &&
              item.resourceKind === "github_repository" &&
              item.status === "active",
          );

      if (!hasReached("projection_repaired")) {
        await this.repairGitHubWorkspaceProjections({
          connectionId: canonical.profile.id,
        });
        let projectionRepaired = true;
        for (const grant of canonicalGrants()) {
          try {
            this.#repository.resolveReadAuthority(
              {
                connectionId: canonical.profile.id,
                grantId: grant.id,
                method: "github.repository.snapshot",
              },
              new Date(),
            );
            if (this.#githubResourceFailures.has(grant.id)) {
              projectionRepaired = false;
            }
          } catch {
            projectionRepaired = false;
          }
        }
        try {
          projectionRepaired =
            projectionRepaired &&
            (await this.#custody.github.hasWorkspaceProjection(
              canonical.profile.id,
            ));
        } catch {
          projectionRepaired = false;
        }
        if (!projectionRepaired) continue;
        appendPhase("projection_repaired");
      }

      if (!hasReached("evidence_replaced")) {
        let evidenceComplete = true;
        for (const grant of canonicalGrants()) {
          const hasFreshEvidence = (): boolean => {
            const completeSnapshotIds = new Set(
              this.#repository
                .listSnapshots()
                .filter(
                  (snapshot) =>
                    snapshot.status === "complete" &&
                    snapshot.components.some(
                      (component) =>
                        component.connectionId === canonical.profile.id &&
                        component.resourceGrantId === grant.id,
                    ),
                )
                .map((snapshot) => snapshot.id),
            );
            return this.#repository
              .listEvidence()
              .some(
                (entry) =>
                  entry.connectionId === canonical.profile.id &&
                  entry.resourceGrantId === grant.id &&
                  completeSnapshotIds.has(entry.locator.snapshotId) &&
                  entry.freshness.state === "fresh" &&
                  Date.parse(entry.freshness.staleAfter) > Date.now(),
              );
          };
          if (!hasFreshEvidence()) {
            try {
              await this.#githubRuntime.syncRepository({
                connectionId: canonical.profile.id,
                grantId: grant.id,
                idempotencyKey: `${journalId}_evidence_${safeGitHubIdentifierFingerprint(
                  grant.id,
                ).slice(0, 16)}`,
                includeChecks: true,
              });
            } catch {
              evidenceComplete = false;
              this.#githubResourceFailures.set(grant.id, "sync");
              continue;
            }
          }
          if (!hasFreshEvidence()) evidenceComplete = false;
        }
        if (!evidenceComplete) continue;
        appendPhase("evidence_replaced");
      }

      if (!hasReached("cleanup_pending")) {
        appendPhase("cleanup_pending");
      }
      if (hasReached("complete")) continue;

      const obsoleteConnectionIds = connectionIds.filter(
        (id) => id !== canonical.profile.id,
      );
      const revokedAt = new Date().toISOString();
      for (const obsoleteConnectionId of obsoleteConnectionIds) {
        this.#repository.revokeConnection(
          obsoleteConnectionId,
          revokedAt,
          createDeveloperRecoveryIdempotencyKey(
            "github_reconcile_revoke",
            `${journalId}:${obsoleteConnectionId}`,
          ),
        );
      }
      let credentialsDeleted = true;
      for (const obsoleteConnectionId of obsoleteConnectionIds) {
        try {
          await this.#custody.github.revokeGitHubCredential(
            obsoleteConnectionId,
          );
        } catch {
          credentialsDeleted = false;
        }
      }
      if (!credentialsDeleted) continue;
      appendPhase("complete");

      // A Reset or duplicate cleanup may be interrupted after authority is
      // revoked but before both encrypted credential copies are deleted. Revoked
      // profiles are never eligible for discovery or reads, so retrying this
      // idempotent cleanup on every reconciliation is safe and restart-resilient.
      for (const profile of this.#repository
        .listConnections()
        .filter(
          (candidate) =>
            candidate.provider === "github" && candidate.status === "revoked",
        )) {
        try {
          await this.#custody.github.revokeGitHubCredential(profile.id);
        } catch {
          // Authority remains revoked. A later startup or Refresh retries cleanup.
        }
      }
    }

    this.#invalidateGitHubDiscoveryCache();
  }

  /**
   * Returns a main-only, non-executable cleanup proof for an independently
   * reviewed obsolete-credential cleanup operation.
   */
  async githubObsoleteCredentialCleanupPlan(input: {
    readonly journalId: string;
  }): Promise<GitHubObsoleteCredentialCleanupPlanV1> {
    this.#assertOpen();
    const journal = this.#repository.githubConnectionReconciliationStatus(
      input.journalId,
    );
    if (
      !journal ||
      (journal.phase !== "cleanup_pending" && journal.phase !== "complete")
    ) {
      throw new TypeError(
        "GitHub cleanup requires a cleanup-pending reconciliation journal.",
      );
    }
    const obsoleteConnectionIds = journal.connectionIds.filter(
      (connectionId) => connectionId !== journal.canonicalConnectionId,
    );
    const obsoleteProfilesRevoked = obsoleteConnectionIds.every(
      (connectionId) =>
        this.#repository
          .listConnections()
          .find((profile) => profile.id === connectionId)?.status === "revoked",
    );
    const canonicalGrants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.connectionId === journal.canonicalConnectionId &&
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.status === "active",
      );
    let canonicalAuthorityComplete = canonicalGrants.length > 0;
    try {
      for (const grant of canonicalGrants) {
        this.#repository.resolveReadAuthority(
          {
            connectionId: journal.canonicalConnectionId,
            grantId: grant.id,
            method: "github.repository.snapshot",
          },
          new Date(),
        );
      }
      canonicalAuthorityComplete =
        canonicalAuthorityComplete &&
        (await this.#custody.github.hasWorkspaceProjection(
          journal.canonicalConnectionId,
        ));
    } catch {
      canonicalAuthorityComplete = false;
    }
    const completeSnapshotIds = new Set(
      this.#repository
        .listSnapshots()
        .filter(
          (snapshot) =>
            snapshot.status === "complete" &&
            snapshot.components.some(
              (component) =>
                component.connectionId === journal.canonicalConnectionId,
            ),
        )
        .map((snapshot) => snapshot.id),
    );
    const evidenceGrants = new Set(
      this.#repository
        .listEvidence()
        .filter(
          (entry) =>
            entry.connectionId === journal.canonicalConnectionId &&
            completeSnapshotIds.has(entry.locator.snapshotId) &&
            entry.freshness.state === "fresh" &&
            Date.parse(entry.freshness.staleAfter) > Date.now(),
        )
        .map((entry) => entry.resourceGrantId),
    );
    const freshEvidenceComplete = canonicalGrants.every((grant) =>
      evidenceGrants.has(grant.id),
    );
    return {
      canonicalConnectionId: journal.canonicalConnectionId,
      eligible:
        canonicalAuthorityComplete &&
        freshEvidenceComplete &&
        obsoleteProfilesRevoked,
      journalId: journal.journalId,
      obsoleteConnectionIds,
      reason: !canonicalAuthorityComplete
        ? "canonical_authority_incomplete"
        : !freshEvidenceComplete
          ? "fresh_evidence_incomplete"
          : !obsoleteProfilesRevoked
            ? "old_profiles_not_revoked"
            : "ready",
    };
  }

  /**
   * Repairs only the credential projection already authorised by an exact
   * active workspace grant and its current canonical permission snapshot.
   * Account authentication alone can never enter this path.
   */
  async repairGitHubWorkspaceProjections(input?: {
    readonly connectionId?: string;
    readonly grantId?: string;
    readonly signal?: AbortSignal;
    readonly skipFreshSync?: boolean;
  }): Promise<void> {
    this.#assertOpen();
    assertRuntimeSignal(input?.signal, "starting GitHub projection repair");
    const connections = new Map(
      this.#repository
        .listConnections()
        .filter((connection) => connection.provider === "github")
        .map((connection) => [connection.id, connection] as const),
    );
    const discoveryByConnection = new Map<
      string,
      ReturnType<GitHubDevelopmentRuntimeType["listRepositories"]>
    >();
    const grants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.status === "active" &&
          (input?.connectionId === undefined ||
            grant.connectionId === input.connectionId) &&
          (input?.grantId === undefined || grant.id === input.grantId),
      );

    for (const grant of grants) {
      assertRuntimeSignal(input?.signal, "checking GitHub projection repair");
      let connection = connections.get(grant.connectionId);
      if (
        !connection ||
        !this.#githubConnectionMayResolveReadAuthority(connection.status)
      ) {
        this.#githubResourceFailures.set(grant.id, "identity");
        continue;
      }

      let providerPrincipalId: string;
      try {
        const verified = await this.#githubConnector.verifyConnectionPrincipal(
          connection,
          { signal: input?.signal },
        );
        if (
          connection.providerPrincipalId !== undefined &&
          connection.providerPrincipalId !== verified.providerPrincipalId
        ) {
          this.#githubResourceFailures.set(grant.id, "identity");
          continue;
        }
        providerPrincipalId = verified.providerPrincipalId;
        if (connection.providerPrincipalId === undefined) {
          connection = this.#repository.bindLegacyGitHubProviderPrincipal(
            connection.id,
            verified.providerPrincipalId,
            verified.displayIdentity,
            new Date().toISOString(),
            createDeveloperMutationIdempotencyKey("github_principal"),
          );
          connections.set(connection.id, connection);
        }
      } catch {
        this.#githubResourceFailures.set(grant.id, "identity");
        continue;
      }

      let discovered: Awaited<
        ReturnType<GitHubDevelopmentRuntimeType["listRepositories"]>
      >;
      try {
        let discovery = discoveryByConnection.get(connection.id);
        if (!discovery) {
          discovery = this.#githubRuntime.listRepositories(connection.id, {
            signal: input?.signal,
          });
          discoveryByConnection.set(connection.id, discovery);
        }
        discovered = await discovery;
      } catch {
        this.#githubResourceFailures.set(grant.id, "installation");
        continue;
      }
      if (
        !discovered.some(
          (repository) =>
            repository.providerRepositoryId === grant.providerResourceId,
        )
      ) {
        this.#githubResourceFailures.set(grant.id, "installation");
        continue;
      }

      try {
        const inspected = await this.#githubConnector.inspectRepository(
          connection,
          grant.providerResourceId,
          { signal: input?.signal },
        );
        if (
          inspected.permission.providerPrincipalId !== providerPrincipalId ||
          inspected.permission.resourceGrantId !== grant.id ||
          inspected.permission.connectionId !== connection.id ||
          inspected.permission.status !== "active"
        ) {
          this.#githubResourceFailures.set(grant.id, "permission");
          continue;
        }
        this.#repository.recordPermission(
          inspected.permission,
          createDeveloperMutationIdempotencyKey("github_permission"),
        );
        this.#repository.resolveReadAuthority(
          {
            connectionId: connection.id,
            grantId: grant.id,
            method: "github.repository.snapshot",
          },
          new Date(),
        );
      } catch {
        this.#githubResourceFailures.set(grant.id, "permission");
        continue;
      }

      try {
        if (
          !(await this.#custody.github.hasWorkspaceProjection(connection.id))
        ) {
          assertRuntimeSignal(input?.signal, "projecting GitHub credentials");
          await this.#custody.github.projectToWorkspace(connection.id);
        }
      } catch {
        this.#githubResourceFailures.set(grant.id, "projection");
        continue;
      }

      if (input?.skipFreshSync && this.#isGitHubGrantSyncFresh(grant.id)) {
        this.#githubResourceFailures.delete(grant.id);
        continue;
      }

      try {
        assertRuntimeSignal(input?.signal, "syncing GitHub evidence");
        await this.#githubRuntime.syncRepository({
          connectionId: connection.id,
          grantId: grant.id,
          idempotencyKey: `github_repair_sync_${randomUUID()}`,
          includeChecks: true,
          signal: input?.signal,
        });
        assertRuntimeSignal(input?.signal, "accepting GitHub evidence");
        const currentGrant = this.#repository
          .listGrants()
          .find((candidate) => candidate.id === grant.id);
        if (!currentGrant || currentGrant.status !== "active") {
          this.#githubResourceFailures.set(grant.id, "permission");
          continue;
        }
        this.#githubResourceFailures.delete(grant.id);
      } catch (error) {
        await this.#recordLocalSyncFailure(connection.id, error, grant.id);
      }
    }
    assertRuntimeSignal(input?.signal, "finishing GitHub projection repair");
  }
  async copyGitHubDiagnosis(): Promise<string> {
    const state = await this.getState();
    return serialiseSafeGitHubConnectionDiagnosis(state.github);
  }
  async resetGitHubConnection(): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    await this.reconcileGitHubConnections();
    const active = this.#repository
      .listConnections()
      .filter(
        (profile) =>
          profile.provider === "github" && profile.status !== "revoked",
      );
    if (active.length === 0) return this.getState();
    if (
      active.some((profile) => this.#hasDurableGitHubIdentityProof(profile.id))
    ) {
      throw new TypeError(
        "Teyrin can still prove this GitHub account. Use Reconnect or Refresh instead of resetting it.",
      );
    }

    const revokedAt = new Date().toISOString();
    for (const profile of active) {
      this.#repository.revokeConnection(
        profile.id,
        revokedAt,
        createDeveloperMutationIdempotencyKey("github_reset"),
      );
    }
    let cleanupFailed = false;
    for (const profile of active) {
      try {
        await this.#custody.github.revokeGitHubCredential(profile.id);
      } catch {
        cleanupFailed = true;
      }
    }
    this.#invalidateGitHubDiscoveryCache();
    this.#githubRepositorySnapshot = undefined;
    this.#githubDiscoveryCache = undefined;
    this.#githubDiscoverySnapshot = undefined;
    this.#githubRepositoryFailure = undefined;
    this.#githubRepositoryRecovery = undefined;
    if (cleanupFailed) {
      throw new TypeError(
        "GitHub authority was revoked, but credential cleanup is incomplete. Restart Teyrin or choose Refresh to retry safely.",
      );
    }
    return this.getState();
  }
  /** Accounts, grants and health, for main's one-record-per-account summary. */
  connectorStoreState(): DeveloperConnectorStoreStateV1 {
    this.#assertOpen();
    return safeConnectorStoreState(
      this.#projectConnectorState({
        manifests: this.#connectorManifests,
        now: new Date(),
        repository: this.#repository,
      }),
    );
  }

  async getState(
    options: {
      readonly signal?: AbortSignal;
      readonly liveAuthority?: boolean;
    } = {},
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    assertRuntimeSignal(options.signal, "reading development state");
    const githubRepositories = await this.#githubRepositoryOptions(
      options.signal,
      options.liveAuthority === true,
    );
    const view = this.#buildView(this.#repository, this.#scope.workspaceId);
    return {
      github: await this.#projectGitHubState(
        githubRepositories,
        options.liveAuthority === true,
        options.signal,
      ),
      githubRepositories,
      view,
    };
  }

  /**
   * Re-read account-level connector discovery without changing any grant.
   *
   * GitHub installation access can change in the browser while Teyrin stays
   * open. The normal state projection is deliberately cached, so a dedicated
   * main-owned refresh is required to make those changes visible immediately.
   */
  async refreshConnections(): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const activeRefreshes = [...this.#githubRepositoryRefreshes.values()];
    await Promise.all(
      activeRefreshes.map((refresh) => refresh.catch(() => undefined)),
    );
    this.#invalidateGitHubDiscoveryCache();
    this.#githubRepositoryFailure = undefined;
    this.#githubRepositoryRecovery = undefined;
    await this.reconcileGitHubConnections();
    await this.repairGitHubWorkspaceProjections();
    return this.getState({ liveAuthority: true });
  }

  #hasDurableGitHubIdentityProof(connectionId: string): boolean {
    const profile = this.#repository
      .listConnections()
      .find(
        (candidate) =>
          candidate.id === connectionId && candidate.provider === "github",
      );
    if (
      profile?.providerPrincipalId &&
      /^[1-9]\d*$/u.test(profile.providerPrincipalId)
    ) {
      return true;
    }
    for (const grant of this.#repository
      .listGrants()
      .filter(
        (candidate) =>
          candidate.connectionId === connectionId &&
          candidate.provider === "github" &&
          candidate.resourceKind === "github_repository" &&
          candidate.status === "active",
      )) {
      try {
        this.#repository.legacyGitHubPrincipalProof(
          connectionId,
          grant.id,
          new Date(),
        );
        return true;
      } catch {
        // Another active grant may retain an exact principal proof.
      }
    }
    return false;
  }

  #githubResetAvailable(): boolean {
    const active = this.#repository
      .listConnections()
      .filter(
        (profile) =>
          profile.provider === "github" && profile.status !== "revoked",
      );
    return (
      active.length > 0 &&
      active.every(
        (profile) => !this.#hasDurableGitHubIdentityProof(profile.id),
      )
    );
  }
  async #canonicalGitHubConnection(
    signal?: AbortSignal,
  ): Promise<ConnectionProfileV1 | undefined> {
    assertRuntimeSignal(signal, "selecting canonical GitHub connection");
    const profiles = this.#repository
      .listConnections()
      .filter((connection) => connection.provider === "github");
    const grants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.status === "active",
      );
    const ranked: {
      readonly activeGrantCount: number;
      readonly numericPrincipal: boolean;
      readonly profile: ConnectionProfileV1;
      readonly projection: boolean;
      readonly usableCredential: boolean;
    }[] = [];

    for (const profile of profiles) {
      const activeGrants = grants.filter(
        (grant) => grant.connectionId === profile.id,
      );
      let principalId = profile.providerPrincipalId;
      if (principalId === undefined) {
        for (const grant of activeGrants) {
          try {
            principalId = this.#repository.legacyGitHubPrincipalProof(
              profile.id,
              grant.id,
              new Date(),
            ).providerPrincipalId;
            break;
          } catch {
            // Another active grant may still carry an exact numeric proof.
          }
        }
      }
      const numericPrincipal =
        principalId !== undefined && /^[1-9][0-9]{0,19}$/u.test(principalId);
      let projection = false;
      let usableCredential = false;
      if (profile.status !== "revoked") {
        try {
          projection =
            activeGrants.length > 0 &&
            (await this.#custody.github.hasWorkspaceProjection(profile.id));
        } catch {
          projection = false;
        }
        try {
          await this.#custody.github.accountCredentialMetadata(profile.id);
          const verified =
            await this.#githubConnector.verifyConnectionPrincipal(profile, {
              signal,
            });
          assertRuntimeSignal(signal, "verifying canonical GitHub connection");
          usableCredential =
            numericPrincipal && verified.providerPrincipalId === principalId;
        } catch {
          usableCredential = false;
        }
      }
      ranked.push({
        activeGrantCount: activeGrants.length,
        numericPrincipal,
        profile,
        projection,
        usableCredential,
      });
    }

    return ranked.sort(
      (left, right) =>
        Number(right.profile.status !== "revoked") -
          Number(left.profile.status !== "revoked") ||
        Number(right.numericPrincipal) - Number(left.numericPrincipal) ||
        right.activeGrantCount - left.activeGrantCount ||
        Number(right.projection) - Number(left.projection) ||
        Number(right.usableCredential) - Number(left.usableCredential) ||
        right.profile.checkedAt.localeCompare(left.profile.checkedAt) ||
        left.profile.id.localeCompare(right.profile.id),
    )[0]?.profile;
  }
  async #canonicalGitHubConnectionForPrincipal(
    providerPrincipalId: string,
    verifiedDisplayIdentity: string,
  ): Promise<ConnectionProfileV1 | undefined> {
    const { githubConnectionMayBeReauthorisedV1 } =
      await import("@teyrin/contracts");
    const grants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.status === "active",
      );
    const candidates: {
      readonly activeGrantCount: number;
      readonly profile: ConnectionProfileV1;
      readonly projection: boolean;
      readonly usableCredential: boolean;
    }[] = [];

    for (const initial of this.#repository
      .listConnections()
      .filter(
        (profile) =>
          profile.provider === "github" &&
          githubConnectionMayBeReauthorisedV1(profile.status),
      )) {
      const activeGrants = grants.filter(
        (grant) => grant.connectionId === initial.id,
      );
      let profile = initial;
      let observedPrincipalId = profile.providerPrincipalId;
      if (observedPrincipalId === undefined) {
        for (const grant of activeGrants) {
          try {
            observedPrincipalId = this.#repository.legacyGitHubPrincipalProof(
              profile.id,
              grant.id,
              new Date(),
            ).providerPrincipalId;
            break;
          } catch {
            // Another active grant may still carry the legacy proof.
          }
        }
        if (observedPrincipalId === providerPrincipalId) {
          profile = this.#repository.bindLegacyGitHubProviderPrincipal(
            profile.id,
            providerPrincipalId,
            verifiedDisplayIdentity,
            new Date().toISOString(),
            createDeveloperMutationIdempotencyKey(
              "github_reauthorise_principal",
            ),
          );
        }
      }
      if (observedPrincipalId !== providerPrincipalId) continue;

      let projection: boolean;
      let usableCredential: boolean;
      try {
        projection =
          activeGrants.length > 0 &&
          (await this.#custody.github.hasWorkspaceProjection(profile.id));
      } catch {
        projection = false;
      }
      try {
        await this.#custody.github.accountCredentialMetadata(profile.id);
        const verified =
          await this.#githubConnector.verifyConnectionPrincipal(profile);
        usableCredential = verified.providerPrincipalId === providerPrincipalId;
      } catch {
        usableCredential = false;
      }
      candidates.push({
        activeGrantCount: activeGrants.length,
        profile,
        projection,
        usableCredential,
      });
    }

    return candidates.sort(
      (left, right) =>
        right.activeGrantCount - left.activeGrantCount ||
        Number(right.projection) - Number(left.projection) ||
        Number(right.usableCredential) - Number(left.usableCredential) ||
        right.profile.checkedAt.localeCompare(left.profile.checkedAt) ||
        left.profile.id.localeCompare(right.profile.id),
    )[0]?.profile;
  }

  async #displayGitHubConnection(): Promise<ConnectionProfileV1 | undefined> {
    const profiles = this.#repository
      .listConnections()
      .filter((connection) => connection.provider === "github");
    const grants = this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.status === "active",
      );
    const ranked: {
      readonly activeGrantCount: number;
      readonly cache: DeveloperGitHubDiscoveryCacheV1 | undefined;
      readonly profile: ConnectionProfileV1;
      readonly projection: boolean;
      readonly synced: boolean;
    }[] = [];
    for (const profile of profiles) {
      const activeGrants = grants.filter(
        (grant) => grant.connectionId === profile.id,
      );
      let projection: boolean;
      try {
        projection =
          activeGrants.length > 0 &&
          (await this.#custody.github.hasWorkspaceProjection(profile.id));
      } catch {
        projection = false;
      }
      let cache: DeveloperGitHubDiscoveryCacheV1 | undefined;
      try {
        cache = this.#repository.getGitHubDiscoveryCache(profile.id);
      } catch {
        cache = undefined;
      }
      const health = this.#repository.accountHealth(profile.id);
      ranked.push({
        activeGrantCount: activeGrants.length,
        cache,
        profile,
        projection,
        synced: health?.lastSuccessfulSyncAt !== undefined,
      });
    }
    return ranked.sort(
      (left, right) =>
        Number(right.profile.status !== "revoked") -
          Number(left.profile.status !== "revoked") ||
        Number(Boolean(right.cache)) - Number(Boolean(left.cache)) ||
        right.activeGrantCount - left.activeGrantCount ||
        Number(right.projection) - Number(left.projection) ||
        Number(right.synced) - Number(left.synced) ||
        compareCodePoints(right.profile.checkedAt, left.profile.checkedAt) ||
        compareCodePoints(left.profile.id, right.profile.id),
    )[0]?.profile;
  }

  async #projectGitHubState(
    discovered: readonly DeveloperRepositoryOptionV1[],
    liveAuthority = false,
    signal?: AbortSignal,
  ): Promise<DeveloperGitHubStateV1> {
    const account = liveAuthority
      ? await this.#canonicalGitHubConnection(signal)
      : await this.#displayGitHubConnection();
    const grants = account
      ? this.#repository
          .listGrants()
          .filter(
            (grant) =>
              grant.provider === "github" &&
              grant.resourceKind === "github_repository" &&
              grant.connectionId === account.id,
          )
      : [];
    const rows = new Map<
      string,
      {
        grant?: (typeof grants)[number];
        repository?: DeveloperRepositoryOptionV1;
      }
    >();
    for (const repository of discovered) {
      if (!account || repository.connectionId !== account.id) continue;
      rows.set(repository.providerRepositoryId, { repository });
    }
    for (const grant of grants) {
      const current = rows.get(grant.providerResourceId) ?? {};
      rows.set(grant.providerResourceId, { ...current, grant });
    }

    const now = new Date();
    const snapshots = this.#repository.listSnapshots();
    const projectionByConnection = new Map<
      string,
      DeveloperGitHubRepositoryStateV1["projection"]
    >();
    const repositories: DeveloperGitHubRepositoryStateV1[] = [];

    for (const [providerRepositoryId, row] of rows) {
      const grant = row.grant;
      const approved = grant?.status === "active";
      let permission: DeveloperGitHubRepositoryStateV1["permission"] =
        "unavailable";
      if (account && approved && grant) {
        try {
          this.#repository.resolveReadAuthority(
            {
              connectionId: account.id,
              grantId: grant.id,
              method: "github.repository.snapshot",
            },
            now,
          );
          permission = "active";
        } catch {
          permission = "unavailable";
        }
      }

      let projection: DeveloperGitHubRepositoryStateV1["projection"] =
        "missing";
      if (account && approved) {
        const cached = projectionByConnection.get(account.id);
        if (cached) {
          projection = cached;
        } else {
          try {
            projection = (await this.#custody.github.hasWorkspaceProjection(
              account.id,
            ))
              ? "present"
              : "missing";
          } catch {
            projection = "invalid";
          }
          projectionByConnection.set(account.id, projection);
        }
      }

      // Current health is defined only by the newest snapshot for this grant.
      // Retained historical snapshots stay addressable for audit, but cannot
      // make a current repository look stale or complete.
      const grantSnapshots = grant
        ? snapshots
            .filter((snapshot) =>
              snapshot.components.some(
                (component) =>
                  component.connectionId === grant.connectionId &&
                  component.resourceGrantId === grant.id,
              ),
            )
            .sort(
              (left, right) =>
                compareCodePoints(right.createdAt, left.createdAt) ||
                compareCodePoints(right.id, left.id),
            )
        : [];
      const newestCompleteIndex = grantSnapshots.findIndex(
        (snapshot) => snapshot.status === "complete",
      );
      const newestCompleteSnapshot =
        newestCompleteIndex >= 0
          ? grantSnapshots[newestCompleteIndex]
          : undefined;
      let evidenceStale =
        newestCompleteIndex > 0 &&
        grantSnapshots
          .slice(0, newestCompleteIndex)
          .some((snapshot) => snapshot.status !== "complete");
      let evidenceUnknown =
        grantSnapshots.length > 0 && !newestCompleteSnapshot;
      let evidenceKnown = false;
      if (newestCompleteSnapshot && grant) {
        const summary = this.#repository.summariseSnapshot(
          newestCompleteSnapshot.id,
        );
        const grantSummary = summary?.byGrant[grant.id];
        if (!summary || !grantSummary) {
          evidenceUnknown = true;
        } else {
          evidenceKnown = true;
          const notFresh = Object.values(grantSummary.notFreshByProvider).some(
            (count) => count > 0,
          );
          const staleFamily = Object.values(grantSummary.byFamily).some(
            (family) =>
              family !== undefined &&
              (family.revoked ||
                (family.earliestStaleAfter !== undefined &&
                  Date.parse(family.earliestStaleAfter) <= now.getTime())),
          );
          if (grantSummary.revokedAtCapture || notFresh || staleFamily) {
            evidenceStale = true;
          }
        }
      }
      const evidenceState: DeveloperGitHubRepositoryStateV1["evidence"] =
        !evidenceKnown
          ? evidenceUnknown
            ? "stale"
            : "missing"
          : evidenceStale
            ? "stale"
            : "complete";
      const available = row.repository !== undefined;
      const resourceFailure = grant
        ? this.#githubResourceFailures.get(grant.id)
        : undefined;
      const readable =
        available &&
        approved &&
        permission === "active" &&
        projection === "present" &&
        (resourceFailure === undefined || resourceFailure === "sync");
      const recovery =
        !account ||
        !this.#githubConnectionMayResolveReadAuthority(account.status) ||
        resourceFailure === "identity"
          ? "reauthorise"
          : resourceFailure === "installation" || (approved && !available)
            ? "manage_installation"
            : !approved
              ? "approve"
              : resourceFailure === "permission" || permission !== "active"
                ? "refresh_permission"
                : resourceFailure === "projection" || projection !== "present"
                  ? "repair_projection"
                  : resourceFailure === "sync" || evidenceState !== "complete"
                    ? "refresh"
                    : "none";
      const health = grant ? this.#repository.grantHealth(grant.id) : undefined;
      repositories.push({
        approved,
        available,
        connectionId:
          account?.id ?? row.repository?.connectionId ?? "unavailable",
        ...(row.repository?.defaultBranch
          ? { defaultBranch: row.repository.defaultBranch }
          : {}),
        displayName:
          row.repository?.fullName ?? grant?.displayName ?? "GitHub repository",
        evidence: evidenceState,
        ...(grant ? { grantId: grant.id } : {}),
        ...(health?.lastSuccessfulSyncAt
          ? { lastSuccessfulSyncAt: health.lastSuccessfulSyncAt }
          : {}),
        permission,
        private: row.repository?.private ?? true,
        projection,
        providerRepositoryId,
        readable,
        recovery,
      });
    }
    repositories.sort((left, right) =>
      left.displayName.localeCompare(right.displayName),
    );

    let currentCache: DeveloperGitHubDiscoveryCacheV1 | undefined;
    if (account && this.#githubDiscoveryCache?.connectionId === account.id) {
      currentCache = this.#githubDiscoveryCache;
    } else if (account) {
      try {
        currentCache = this.#repository.getGitHubDiscoveryCache(account.id);
      } catch {
        currentCache = undefined;
      }
    }
    const discoveryRefreshing = account
      ? this.#githubRepositoryRefreshes.has(account.id)
      : false;
    const discoveryStale = account
      ? !currentCache || this.#githubCacheIsStale(currentCache)
      : false;
    const discoverySnapshot =
      this.#githubDiscoveryConnectionId === account?.id
        ? this.#githubDiscoverySnapshot
        : undefined;
    const discoveryCheckedAt =
      currentCache?.checkedAt ?? discoverySnapshot?.checkedAt;

    let discoveryState: GitHubDiscoveryStateV1 = "degraded";
    if (account) {
      if (!this.#githubConnectionMayAttemptDiscovery(account.status)) {
        discoveryState = "reauthorise";
      } else if (this.#githubRepositoryRecovery === "install_app") {
        discoveryState = "install_app";
      } else if (this.#githubRepositoryRecovery === "select_repositories") {
        discoveryState = "select_repositories";
      } else if (this.#githubRepositoryRecovery === "reauthorize") {
        discoveryState = "reauthorise";
      } else if (
        this.#githubRepositoryFailure ||
        (discoveryRefreshing && !currentCache)
      ) {
        discoveryState = "degraded";
      } else {
        discoveryState = "ready";
      }
    }

    let credentialMetadata:
      | {
          readonly credentialKind: "device_access_token" | "fine_grained_pat";
          readonly expiresAt?: string;
        }
      | undefined;
    if (account && account.status !== "revoked") {
      try {
        credentialMetadata =
          await this.#custody.github.accountCredentialMetadata(account.id);
      } catch {
        // Credential absence is represented by omitted metadata and the
        // account/discovery health. No secret-store error crosses to the UI.
      }
    }

    return {
      account: account
        ? {
            authType:
              account.authType === "oauth_device"
                ? "oauth_device"
                : "personal_token",
            connectionId: account.id,
            connectionStatus: account.status,
            ...(credentialMetadata?.expiresAt
              ? { credentialExpiresAt: credentialMetadata.expiresAt }
              : {}),
            ...(credentialMetadata
              ? { credentialKind: credentialMetadata.credentialKind }
              : {}),
            displayIdentity: account.displayIdentity,
            ...("providerPrincipalId" in account &&
            typeof account.providerPrincipalId === "string"
              ? {
                  providerPrincipalFingerprint: safeGitHubIdentifierFingerprint(
                    account.providerPrincipalId,
                  ),
                }
              : {}),
            state:
              account.status === "revoked"
                ? "revoked"
                : account.status === "needs_reauthorisation" ||
                    account.status === "not_configured"
                  ? "reauthorisation_required"
                  : "signed_in",
          }
        : undefined,
      discovery: {
        approvedRepositoryCount: repositories.filter((item) => item.approved)
          .length,
        ...(discoveryCheckedAt ? { checkedAt: discoveryCheckedAt } : {}),
        exposedRepositoryCount:
          discoverySnapshot?.exposedRepositoryCount ??
          currentCache?.repositories.length ??
          discovered.length,
        installationCount:
          discoverySnapshot?.installationCount ??
          currentCache?.installationCount ??
          0,
        repositoriesPerInstallation:
          discoverySnapshot?.repositoriesPerInstallation ??
          currentCache?.repositoriesPerInstallation ??
          [],
        readableRepositoryCount: repositories.filter((item) => item.readable)
          .length,
        resetAvailable: this.#githubResetAvailable(),
        refreshing: discoveryRefreshing,
        stale: discoveryStale,
        state: discoveryState,
      },
      repositories,
    };
  }
  #applyGitHubDiscoveryCache(
    cache: DeveloperGitHubDiscoveryCacheV1,
  ): readonly DeveloperRepositoryOptionV1[] {
    this.#githubDiscoveryCache = cache;
    this.#githubDiscoveryConnectionId = cache.connectionId;
    const repositories = cache.repositories.map((repository) => ({
      connectionId: cache.connectionId,
      defaultBranch: repository.defaultBranch,
      fullName: repository.fullName,
      private: repository.private,
      providerRepositoryId: repository.providerRepositoryId,
    }));
    this.#githubRepositorySnapshot = repositories;
    this.#githubDiscoverySnapshot = {
      checkedAt: cache.checkedAt,
      exposedRepositoryCount: repositories.length,
      installationCount: cache.installationCount,
      repositoriesPerInstallation: cache.repositoriesPerInstallation.map(
        (installation) => ({ ...installation }),
      ),
    };
    return repositories;
  }

  #localGitHubRepositoryOptions(
    connection: ConnectionProfileV1,
  ): readonly DeveloperRepositoryOptionV1[] {
    return this.#repository
      .listGrants()
      .filter(
        (grant) =>
          grant.provider === "github" &&
          grant.resourceKind === "github_repository" &&
          grant.connectionId === connection.id &&
          grant.status === "active",
      )
      .map((grant) => {
        const ref = grant.selectors.find((selector) => selector.kind === "ref");
        return {
          connectionId: connection.id,
          defaultBranch:
            ref && typeof ref.value === "string" ? ref.value : "main",
          fullName: grant.displayName,
          private: true,
          providerRepositoryId: grant.providerResourceId,
        };
      })
      .sort(
        (left, right) =>
          compareCodePoints(
            left.providerRepositoryId,
            right.providerRepositoryId,
          ) || compareCodePoints(left.fullName, right.fullName),
      );
  }

  #githubCacheIsStale(cache: DeveloperGitHubDiscoveryCacheV1): boolean {
    return Date.parse(cache.staleAt) <= Date.now();
  }

  #githubPrincipalFingerprint(
    connection: ConnectionProfileV1,
  ): string | undefined {
    if (
      connection.providerPrincipalId &&
      /^[1-9][0-9]{0,19}$/u.test(connection.providerPrincipalId)
    ) {
      return safeGitHubIdentifierFingerprint(connection.providerPrincipalId);
    }
    for (const grant of this.#repository
      .listGrants()
      .filter(
        (candidate) =>
          candidate.provider === "github" &&
          candidate.resourceKind === "github_repository" &&
          candidate.connectionId === connection.id &&
          candidate.status === "active",
      )) {
      try {
        const proof = this.#repository.legacyGitHubPrincipalProof(
          connection.id,
          grant.id,
          new Date(),
        );
        return safeGitHubIdentifierFingerprint(proof.providerPrincipalId);
      } catch {
        // A cache is not written until a stable principal is available.
      }
    }
    return undefined;
  }

  #startGitHubRepositoryRefresh(
    connection: ConnectionProfileV1,
    signal?: AbortSignal,
  ): Promise<readonly DeveloperRepositoryOptionV1[]> {
    const existing = this.#githubRepositoryRefreshes.get(connection.id);
    if (existing) return existing;
    const refresh = this.#loadGitHubRepositoryOptions(signal, connection);
    this.#githubRepositoryRefreshes.set(connection.id, refresh);
    void refresh
      .finally(() => {
        if (this.#githubRepositoryRefreshes.get(connection.id) === refresh) {
          this.#githubRepositoryRefreshes.delete(connection.id);
        }
      })
      .catch(() => undefined);
    return refresh;
  }

  #invalidateGitHubDiscoveryCache(connectionId?: string): void {
    const ids = connectionId
      ? [connectionId]
      : this.#repository
          .listConnections()
          .filter((connection) => connection.provider === "github")
          .map((connection) => connection.id);
    const staleAt = new Date().toISOString();
    for (const id of ids) {
      try {
        const cache = this.#repository.invalidateGitHubDiscoveryCache(
          id,
          staleAt,
          "github_cache_invalidate_" +
            id +
            "_" +
            staleAt.replace(/[^A-Za-z0-9._-]/gu, "-"),
        );
        if (cache && this.#githubDiscoveryCache?.connectionId === id) {
          this.#githubDiscoveryCache = cache;
          this.#githubDiscoveryConnectionId = id;
          this.#githubDiscoverySnapshot = {
            checkedAt: cache.checkedAt,
            exposedRepositoryCount: cache.repositories.length,
            installationCount: cache.installationCount,
            repositoriesPerInstallation: cache.repositoriesPerInstallation.map(
              (installation) => ({ ...installation }),
            ),
          };
        }
      } catch {
        // Invalidation is best effort; the in-memory refresh still fails closed.
      }
    }
  }

  #githubRepositorySnapshotFor(
    connectionId: string,
  ): readonly DeveloperRepositoryOptionV1[] | undefined {
    if (!this.#githubRepositorySnapshot) return undefined;
    return this.#githubRepositorySnapshot.every(
      (repository) => repository.connectionId === connectionId,
    )
      ? this.#githubRepositorySnapshot
      : undefined;
  }

  async #githubRepositoryOptions(
    signal?: AbortSignal,
    liveAuthority = false,
  ): Promise<readonly DeveloperRepositoryOptionV1[]> {
    assertRuntimeSignal(signal, "reading GitHub repositories");
    const connection = liveAuthority
      ? await this.#canonicalGitHubConnection(signal)
      : await this.#displayGitHubConnection();
    if (!connection) {
      this.#githubRepositorySnapshot = undefined;
      this.#githubDiscoveryCache = undefined;
      this.#githubDiscoveryConnectionId = undefined;
      this.#githubDiscoverySnapshot = undefined;
      return [];
    }

    // A revoked connection is never allowed to project its last-known-good
    // discovery data. The encrypted cache remains available for audit and
    // future re-authorisation, but it is not a display or read authority.
    if (connection.status === "revoked") {
      this.#githubRepositorySnapshot = [];
      this.#githubDiscoveryCache = undefined;
      this.#githubDiscoveryConnectionId = connection.id;
      this.#githubDiscoverySnapshot = undefined;
      return [];
    }

    if (!liveAuthority) {
      let cache: DeveloperGitHubDiscoveryCacheV1 | undefined;
      try {
        cache = this.#repository.getGitHubDiscoveryCache(connection.id);
      } catch {
        this.#githubRepositoryFailure =
          "Saved GitHub discovery data needs a fresh check.";
      }
      if (cache && cache.connectionId === connection.id) {
        const repositories = this.#applyGitHubDiscoveryCache(cache);
        if (this.#githubCacheIsStale(cache)) {
          void this.#startGitHubRepositoryRefresh(connection).catch(
            () => undefined,
          );
        }
        return repositories;
      }
      const repositories = this.#localGitHubRepositoryOptions(connection);
      this.#githubRepositorySnapshot = repositories;
      this.#githubDiscoveryCache = undefined;
      this.#githubDiscoveryConnectionId = connection.id;
      this.#githubDiscoverySnapshot = undefined;
      void this.#startGitHubRepositoryRefresh(connection).catch(
        () => undefined,
      );
      return repositories;
    }

    this.#githubRepositoryFailure = undefined;
    this.#githubRepositoryRecovery = undefined;
    const refresh = this.#startGitHubRepositoryRefresh(connection, signal);
    const repositories = await refresh;
    assertRuntimeSignal(signal, "accepting GitHub repositories");
    return repositories;
  }

  async #loadGitHubRepositoryOptions(
    signal?: AbortSignal,
    providedConnection?: ConnectionProfileV1,
  ): Promise<readonly DeveloperRepositoryOptionV1[]> {
    assertRuntimeSignal(signal, "loading GitHub repositories");
    const connection =
      providedConnection ?? (await this.#canonicalGitHubConnection(signal));
    if (!connection) {
      this.#githubDiscoverySnapshot = undefined;
      return [];
    }
    if (!this.#githubConnectionMayAttemptDiscovery(connection.status)) {
      this.#githubRepositoryFailure =
        "GitHub account access needs to be renewed before repositories can be checked.";
      this.#githubRepositoryRecovery = "reauthorize";
      this.#invalidateGitHubDiscoveryCache(connection.id);
      return (
        this.#githubRepositorySnapshotFor(connection.id) ??
        this.#localGitHubRepositoryOptions(connection)
      );
    }

    try {
      const access = await this.#githubConnector.describeAccess(connection, {
        signal,
      });
      const repositories = await this.#githubRuntime.listRepositories(
        connection.id,
        { signal },
      );
      assertRuntimeSignal(signal, "accepting GitHub discovery");
      const checkedAt = new Date().toISOString();
      const byId = new Map<string, DeveloperRepositoryOptionV1>();
      for (const repository of repositories) {
        byId.set(repository.providerRepositoryId, {
          connectionId: connection.id,
          defaultBranch: repository.defaultBranch,
          fullName: repository.fullName,
          private: repository.isPrivate,
          providerRepositoryId: repository.providerRepositoryId,
        });
      }
      const discovered = [...byId.values()].sort(
        (left, right) =>
          compareCodePoints(
            left.providerRepositoryId,
            right.providerRepositoryId,
          ) || compareCodePoints(left.fullName, right.fullName),
      );
      // Do not let a refresh that started before disconnect/revocation write
      // health, cache, or in-memory state for an obsolete connection.
      const currentConnection = this.#repository
        .listConnections()
        .find((candidate) => candidate.id === connection.id);
      if (
        !currentConnection ||
        currentConnection.provider !== "github" ||
        currentConnection.status === "revoked" ||
        currentConnection.providerPrincipalId !== connection.providerPrincipalId
      ) {
        this.#githubRepositorySnapshot = [];
        this.#githubDiscoveryCache = undefined;
        this.#githubDiscoveryConnectionId = connection.id;
        this.#githubDiscoverySnapshot = undefined;
        return [];
      }
      this.#repository.recordAccountHealth(
        {
          checkedAt,
          connectionId: connection.id,
          contractVersion: connection.contractVersion,
          lastSuccessfulSyncAt: checkedAt,
          status: "connected",
        },
        createDeveloperMutationIdempotencyKey("github_discovery_success"),
      );
      const repositoriesPerInstallation = access.repositoriesPerInstallation
        .map((installation) => ({
          installationFingerprint: safeGitHubIdentifierFingerprint(
            installation.installationId,
          ),
          repositoryCount: installation.repositoryCount,
        }))
        .sort((left, right) =>
          compareCodePoints(
            left.installationFingerprint,
            right.installationFingerprint,
          ),
        );
      this.#githubDiscoveryConnectionId = connection.id;
      this.#githubDiscoverySnapshot = {
        checkedAt,
        exposedRepositoryCount: access.repositories,
        installationCount: access.installations,
        repositoriesPerInstallation,
      };
      this.#githubRepositorySnapshot = discovered;
      this.#githubRepositoryFailure = undefined;
      this.#githubRepositoryRecovery = undefined;
      if (access.installations === 0) {
        this.#githubRepositoryFailure =
          "The Teyrin GitHub App is not installed on this account.";
        this.#githubRepositoryRecovery = "install_app";
      } else if (access.repositories === 0) {
        this.#githubRepositoryFailure =
          "The GitHub App is installed, but no repositories are selected.";
        this.#githubRepositoryRecovery = "select_repositories";
      }
      const principalFingerprint = this.#githubPrincipalFingerprint(connection);
      if (principalFingerprint) {
        const cache: DeveloperGitHubDiscoveryCacheV1 = {
          checkedAt,
          connectionId: connection.id,
          contractVersion: "2026-09-02.1",
          installationCount: access.installations,
          providerPrincipalFingerprint: principalFingerprint,
          repositories: discovered,
          repositoriesPerInstallation,
          repositorySetDigest: githubRepositorySetDigest(discovered),
          staleAt: new Date(
            Date.parse(checkedAt) + GITHUB_DISCOVERY_CACHE_TTL_MS,
          ).toISOString(),
        };
        try {
          this.#githubDiscoveryCache =
            this.#repository.saveGitHubDiscoveryCache(
              cache,
              "github_discovery_cache_" +
                connection.id +
                "_" +
                checkedAt.replace(/[^A-Za-z0-9._-]/gu, "-"),
            );
        } catch {
          // A cache write must never hide a successful live discovery.
          this.#githubDiscoveryCache = undefined;
        }
      } else {
        this.#githubDiscoveryCache = undefined;
      }
      return discovered;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (this.#githubDiscoveryCache?.connectionId === connection.id) {
        this.#invalidateGitHubDiscoveryCache(connection.id);
      }
      const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : undefined;
      const needsReauthorisation =
        connection.status === "needs_reauthorisation" ||
        code === "token_expired" ||
        code === "access_denied";
      this.#githubRepositoryFailure = needsReauthorisation
        ? "GitHub account access needs to be renewed before repositories can be checked."
        : "GitHub repository discovery is temporarily unavailable. Existing approved repositories remain visible below.";
      this.#githubRepositoryRecovery = needsReauthorisation
        ? "reauthorize"
        : undefined;
      const previous = this.#repository.accountHealth(connection.id);
      const retryAt =
        error &&
        typeof error === "object" &&
        "retryAt" in error &&
        typeof error.retryAt === "string"
          ? error.retryAt
          : undefined;
      try {
        this.#repository.recordAccountHealth(
          {
            checkedAt: new Date().toISOString(),
            connectionId: connection.id,
            contractVersion: connection.contractVersion,
            errorCode:
              code === "token_expired"
                ? "token_expired"
                : code === "rate_limited"
                  ? "rate_limited"
                  : code === "access_denied"
                    ? "access_denied"
                    : "provider_unavailable",
            ...(previous?.lastSuccessfulSyncAt
              ? { lastSuccessfulSyncAt: previous.lastSuccessfulSyncAt }
              : {}),
            ...(retryAt ? { retryAt } : {}),
            status: needsReauthorisation
              ? "needs_reauthorisation"
              : code === "rate_limited"
                ? "rate_limited"
                : "degraded",
          },
          createDeveloperMutationIdempotencyKey("github_discovery_failure"),
        );
      } catch {
        // A health-write failure must not mask the provider failure.
      }
      return (
        this.#githubRepositorySnapshotFor(connection.id) ??
        this.#localGitHubRepositoryOptions(connection)
      );
    }
  }

  /**
   * The live connections the chat tools may use, each with its connector.
   * Credentials stay inside the connectors; nothing here exposes a token.
   */
  /**
   * Main-process-only helper for explicit Phase B cloud connector promotion.
   * Reads the stored GitHub or Notion credential from custody so it can be
   * posted directly to Teyrin Cloud. Never exposed to the renderer.
   */
  async exportCloudConnectorCredential(provider: "github" | "notion"): Promise<
    | {
        readonly displayName: string;
        readonly oauthBundle: {
          readonly accessToken: string;
          readonly clientId?: string;
          readonly expiresAt?: string;
          readonly refreshToken?: string;
          readonly tokenEndpoint?: string;
        };
      }
    | undefined
  > {
    if (this.#closed) return undefined;
    const connections = this.#repository
      .listConnections()
      .filter(
        (connection) =>
          connection.provider === provider &&
          (connection.status === "connected" ||
            connection.status === "degraded"),
      )
      .sort((a, b) => compareCodePoints(b.checkedAt, a.checkedAt));
    const connection = connections[0];
    if (!connection) return undefined;

    if (provider === "github") {
      const token = await this.#custody.github.issueGitHubDiscoveryAccessToken({
        connectionId: connection.id,
      });
      const githubOAuthExchangeUrl =
        "https://github.com/login/oauth/access_token";
      return {
        displayName: connection.displayIdentity
          ? `GitHub (${connection.displayIdentity})`
          : "GitHub",
        oauthBundle: {
          accessToken: token.accessToken,
          ...(token.clientId ? { clientId: token.clientId } : {}),
          ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
          ...(token.refreshToken
            ? {
                refreshToken: token.refreshToken,
                tokenEndpoint: githubOAuthExchangeUrl,
              }
            : {}),
        },
      };
    }

    const token = await this.#custody.notion.issueNotionAccessToken({
      connectionId: connection.id,
    });
    return {
      displayName: connection.displayIdentity
        ? `Notion (${connection.displayIdentity})`
        : "Notion",
      oauthBundle: {
        accessToken: token.accessToken,
      },
    };
  }

  /**
   * Main-process-only helper for Finding 4 `/demote` handback.
   * Restores a rotated GitHub OAuth bundle returned by Teyrin Cloud into OS
   * `safeStorage` BEFORE the promoted flag is cleared.
   */
  async importHandedBackGitHubOAuthBundle(
    bundle: CloudConnectorOAuthBundleV1,
  ): Promise<boolean> {
    if (this.#closed) return false;
    const connection = this.#repository
      .listConnections()
      .filter(
        (candidate) =>
          candidate.provider === "github" &&
          (candidate.status === "connected" || candidate.status === "degraded"),
      )
      .sort((a, b) => compareCodePoints(b.checkedAt, a.checkedAt))[0];
    if (!connection) return false;
    const existing = await this.#custody.github
      .readLocalAccountCredential(connection.id)
      .catch(() => undefined);
    const accessToken = bundle.accessToken.trim();
    if (!accessToken) return false;
    let expiresAt: string | undefined = existing?.expiresAt;
    if (
      typeof bundle.expiresAt === "number" &&
      Number.isFinite(bundle.expiresAt)
    ) {
      expiresAt = new Date(bundle.expiresAt).toISOString();
    } else if (
      typeof bundle.expiresAt === "string" &&
      bundle.expiresAt.trim() &&
      Number.isFinite(Date.parse(bundle.expiresAt.trim()))
    ) {
      expiresAt = new Date(Date.parse(bundle.expiresAt.trim())).toISOString();
    }
    const clientId = bundle.clientId?.trim() || existing?.clientId;
    const refreshToken = bundle.refreshToken?.trim() || existing?.refreshToken;
    const credentialKind =
      existing?.credentialKind ??
      (refreshToken ? "device_access_token" : "fine_grained_pat");
    await this.#custody.github.storeGitHubCredential({
      accessToken,
      ...(clientId ? { clientId } : {}),
      connectionId: connection.id,
      credentialKind,
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshToken ? { refreshToken } : {}),
    });
    if (await this.#custody.github.hasWorkspaceProjection(connection.id)) {
      await this.#custody.github.projectToWorkspace(connection.id);
    }
    return true;
  }

  liveConnections(): {
    readonly cloudflare?: {
      readonly accountId: string;
      readonly connection: ConnectionProfileV1;
      readonly connector: CloudflareConnectorType;
    };
    readonly github?: {
      readonly connection: ConnectionProfileV1;
      readonly connector: GitHubConnectorType;
    };
    readonly notion?: {
      readonly connection: ConnectionProfileV1;
      readonly connector: NotionConnectorType;
      readonly grantedRootPageIds: readonly string[];
    };
    readonly sentry?: {
      readonly connection: ConnectionProfileV1;
      readonly connector: SentryConnectorType;
      readonly organisations: readonly string[];
    };
  } {
    if (this.#closed) return {};
    const connections = this.#repository
      .listConnections()
      .filter(
        (connection) =>
          connection.status === "connected" || connection.status === "degraded",
      );
    const latest = (provider: string) =>
      connections
        .filter((connection) => connection.provider === provider)
        .sort((left, right) =>
          right.checkedAt.localeCompare(left.checkedAt),
        )[0];
    const cloudflare = latest("cloudflare");
    const github = latest("github");
    const notion = latest("notion");
    const sentry = latest("sentry");
    const activeGrants = this.#repository.listGrants();
    const cloudflareAccountId = cloudflare
      ? activeGrants.find(
          (grant) =>
            grant.connectionId === cloudflare.id &&
            grant.provider === "cloudflare" &&
            grant.status === "active" &&
            grant.providerResourceId.trim().length > 0,
        )?.providerResourceId
      : undefined;
    const notionRootPageIds = notion
      ? [
          ...new Set(
            activeGrants
              .filter(
                (grant) =>
                  grant.connectionId === notion.id &&
                  grant.provider === "notion" &&
                  grant.resourceKind === "notion_page_root" &&
                  grant.status === "active",
              )
              .map((grant) => grant.providerResourceId)
              .filter(Boolean),
          ),
        ]
      : [];
    const organisations = sentry
      ? [
          ...new Set(
            activeGrants
              .filter(
                (grant) =>
                  grant.connectionId === sentry.id && grant.status === "active",
              )
              .map((grant) => grant.providerResourceId.split("/")[0] ?? "")
              .filter(Boolean),
          ),
        ]
      : [];
    return {
      ...(cloudflare && cloudflareAccountId
        ? {
            cloudflare: {
              accountId: cloudflareAccountId,
              connection: cloudflare,
              connector: this.#cloudflareConnector,
            },
          }
        : {}),
      ...(github
        ? { github: { connection: github, connector: this.#githubConnector } }
        : {}),
      ...(notion && notionRootPageIds.length > 0
        ? {
            notion: {
              connection: notion,
              connector: this.#notionConnector,
              grantedRootPageIds: notionRootPageIds,
            },
          }
        : {}),
      ...(sentry && organisations.length
        ? {
            sentry: {
              connection: sentry,
              connector: this.#sentryConnector,
              organisations,
            },
          }
        : {}),
    };
  }

  /** Safe account-discovery failure used by the review fallback. */
  /** Whether a live GitHub connection exists, so a review can be offered. */
  hasGitHubConnection(): boolean {
    this.#assertOpen();
    return this.#repository
      .listConnections()
      .some(
        (connection) =>
          connection.provider === "github" && connection.status !== "revoked",
      );
  }

  githubRepositoryFailure(): string | undefined {
    return this.#githubRepositoryFailure;
  }

  /** @deprecated The canonical GitHub state projection supersedes this hint. */
  githubRepositoryRecovery(): GitHubRepositoryRecoveryV1 | undefined {
    return this.#githubRepositoryRecovery;
  }

  /**
   * The apps with their own sign-in here, for the owner's other computers.
   * Main process only. A sign-in that renews itself is described, not returned:
   * the other computer gets short-lived access from Teyrin Cloud instead.
   */
  async connectionsForOtherComputers(): Promise<
    readonly DeveloperConnectionForOthersV1[]
  > {
    if (this.#closed) return [];
    const found: DeveloperConnectionForOthersV1[] = [];
    const seen = new Set<string>();
    const connections = this.#repository
      .listConnections()
      .filter(({ status }) => status === "connected" || status === "degraded")
      .sort((a, b) => compareCodePoints(b.checkedAt, a.checkedAt));
    for (const { displayIdentity, id, provider } of connections) {
      if (seen.has(provider)) continue;
      seen.add(provider);
      const base = {
        connectionId: id,
        ...(displayIdentity ? { displayIdentity } : {}),
        provider,
      };
      const grants = this.#repository
        .listGrants()
        .filter(
          (grant) => grant.connectionId === id && grant.status === "active",
        );
      const grant = grants[0];
      try {
        if (provider === "github") {
          const token =
            await this.#custody.github.readLocalAccountCredential(id);
          const renews = Boolean(token.refreshToken ?? token.expiresAt);
          found.push({
            ...base,
            details: {
              ...(displayIdentity ? { account: displayIdentity } : {}),
              method:
                token.credentialKind === "device_access_token"
                  ? "browser"
                  : "token",
              repositories: grants
                .map(({ providerResourceId }) => providerResourceId)
                .sort(),
            },
            ...(renews ? {} : { key: token.accessToken }),
          });
        } else if (provider === "notion") {
          const token = await this.#custody.notion.issueNotionAccessToken({
            connectionId: id,
          });
          found.push({
            ...base,
            details: {
              ...(displayIdentity ? { account: displayIdentity } : {}),
              ...(grant
                ? {
                    displayName: grant.displayName,
                    rootId: grant.providerResourceId,
                  }
                : {}),
            },
            key: token.accessToken,
          });
        } else if (provider === "supabase" && grant) {
          const projectRef = grant.providerResourceId;
          const token = await this.#custody.supabase.issueSupabaseAccessToken({
            connectionId: id,
            projectRef,
          });
          found.push({
            ...base,
            details: { projectRef },
            key: token.accessToken,
          });
        } else if (provider === "cloudflare" && grant) {
          const accountId = grant.providerResourceId;
          const token = await this.#custody.cloudflare.issueCloudflareApiToken({
            accountId,
            connectionId: id,
          });
          found.push({ ...base, details: { accountId }, key: token.apiToken });
        } else if (provider === "sentry" && grant?.providerParentResourceId) {
          const organisationSlug = grant.providerParentResourceId;
          const token = await this.#custody.sentry.issueSentryAccessToken({
            connectionId: id,
            organisationSlug,
          });
          found.push({
            ...base,
            details: {
              organisationSlug,
              projectSlug: grant.providerResourceId.slice(
                organisationSlug.length + 1,
              ),
            },
            key: token.accessToken,
          });
        } else {
          found.push({ ...base, unreadable: true });
        }
      } catch {
        found.push({ ...base, unreadable: true });
      }
    }
    return found;
  }

  /** The newest working connection to an app, by its id on this computer. */
  connectedId(provider: string): string | undefined {
    return this.#repository
      .listConnections()
      .filter(
        (connection) =>
          connection.provider === provider &&
          (connection.status === "connected" ||
            connection.status === "degraded"),
      )
      .sort((a, b) => compareCodePoints(b.checkedAt, a.checkedAt))[0]?.id;
  }

  async connectGitHub(
    accessToken: string,
    method: "browser" | "token" = "token",
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const connection =
      method === "browser"
        ? await this.#githubConnector.connectIssuedSession(accessToken)
        : await this.#githubConnector.connectPersonalToken(accessToken);
    this.#githubRuntime.registerConnection(
      connection,
      `github_connect_${randomUUID()}`,
    );
    this.#invalidateGitHubDiscoveryCache();
    this.#githubRepositorySnapshot = undefined;
    this.#githubDiscoveryCache = undefined;
    this.#githubDiscoveryConnectionId = undefined;
    this.#githubDiscoverySnapshot = undefined;
    await this.reconcileGitHubConnections();
    await this.repairGitHubWorkspaceProjections();
    return this.getState({ liveAuthority: true });
  }

  /**
   * Browser sign-in for GitHub.
   *
   * The device flow shows a short code, opens GitHub in the user's own
   * browser, and polls until they authorise. No token is typed into Teyrin and
   * no client secret exists, which is why this is the right flow for a desktop
   * application.
   */
  async connectGitHubWithBrowser(input: {
    readonly clientId: string;
    readonly onCode: (code: {
      readonly userCode: string;
      readonly verificationUri: string;
    }) => void;
    /** Authorized, but the app is not installed on any account yet. */
    readonly onInstallationRequired?: () => void;
    readonly signal?: AbortSignal;
  }): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const flow = await this.#githubConnector.beginDeviceFlow(input.clientId);
    input.onCode({
      userCode: flow.userCode,
      verificationUri: flow.verificationUri,
    });
    const deadline = Date.parse(flow.expiresAt);
    for (;;) {
      if (input.signal?.aborted) {
        throw new TypeError("GitHub sign-in was cancelled.");
      }
      if (Date.now() >= deadline) {
        throw new TypeError("GitHub sign-in expired before it was approved.");
      }
      const result = await this.#githubConnector.pollDeviceFlow(flow.flowId);
      if (result.status === "connected") {
        const replacementPrincipalId =
          result.connection.profile.providerPrincipalId;
        if (
          !replacementPrincipalId ||
          !/^[1-9][0-9]{0,19}$/u.test(replacementPrincipalId)
        ) {
          throw new TypeError(
            "GitHub reauthorisation did not return a stable numeric identity.",
          );
        }
        const previous = await this.#canonicalGitHubConnectionForPrincipal(
          replacementPrincipalId,
          result.connection.profile.displayIdentity,
        );
        const connection = previous
          ? await this.#githubConnector.adoptReauthorisedDeviceConnection(
              previous,
              result.connection,
            )
          : result.connection;
        if (previous) {
          this.#repository.reauthoriseGitHubConnection(
            connection.profile,
            createDeveloperMutationIdempotencyKey("github_reauthorise"),
          );
        } else {
          this.#githubRuntime.registerConnection(
            connection,
            createDeveloperMutationIdempotencyKey("github_connect"),
          );
        }
        this.#invalidateGitHubDiscoveryCache();
        this.#githubRepositorySnapshot = undefined;
        this.#githubDiscoveryCache = undefined;
        this.#githubDiscoveryConnectionId = undefined;
        this.#githubDiscoverySnapshot = undefined;
        await this.reconcileGitHubConnections();
        await this.repairGitHubWorkspaceProjections();

        // Authorizing says who you are. It does not say which repositories
        // Teyrin may read: that is the app installation. Critically, use the
        // same diagnosed repository path as the Connections screen. Treating
        // a failed list request as [] used to send an already-authorised
        // account back to repository selection and obscured the real recovery.
        const repositories = await this.#githubRepositoryOptions(
          undefined,
          true,
        );
        if (
          requiresGitHubInstallationFollowUp(
            repositories.length,
            this.#githubRepositoryRecovery,
          )
        ) {
          input.onInstallationRequired?.();
        }
        return this.getState({ liveAuthority: true });
      }
      // The provider sets the interval, and asking faster than it allows earns
      // a slow-down rather than a quicker answer.
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(1, result.retryAfterSeconds) * 1_000),
      );
    }
  }

  async grantGitHubRepository(
    input: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    assertRuntimeSignal(options.signal, "granting GitHub repository");
    const value = githubGrantInput(input);
    const activeGrantIdsBefore = new Set(
      this.#repository
        .listGrants()
        .filter(
          (grant) =>
            grant.connectionId === value.connectionId &&
            grant.status === "active",
        )
        .map((grant) => grant.id),
    );

    // Repository inspection uses only the account discovery credential. The
    // exact canonical grant and permission must commit before a decryptable
    // workspace credential can be created. Reversing these two operations
    // closes the crash seam where a failed first grant left content authority
    // material in an ungranted workspace.
    const grant = await this.#githubRuntime.grantRepository({
      classificationCeiling: "confidential",
      connectionId: value.connectionId,
      idempotencyKey: `github_grant_${randomUUID()}`,
      providerRepositoryId: value.providerRepositoryId,
      selectors: value.ref ? [{ kind: "ref", value: value.ref }] : undefined,
      signal: options.signal,
    });

    let hasProjection: boolean;
    try {
      hasProjection = await this.#custody.github.hasWorkspaceProjection(
        value.connectionId,
      );
    } catch (error) {
      this.#rollbackUnprojectedGitHubGrant(
        grant.id,
        activeGrantIdsBefore,
        value.connectionId,
        error,
      );
      throw error;
    }

    assertRuntimeSignal(options.signal, "projecting GitHub credentials");
    if (!hasProjection) {
      try {
        await this.#custody.github.projectToWorkspace(value.connectionId);
        assertRuntimeSignal(
          options.signal,
          "finishing GitHub credential projection",
        );
      } catch (error) {
        // The broker uses atomic replacement, but a failure is treated as an
        // indeterminate partial projection. Remove it because this branch is
        // reached only when no prior workspace proof existed. A failed
        // additional grant with an existing proof never enters this cleanup.
        await this.#custody.github
          .withdrawFromWorkspace(value.connectionId)
          .catch(() => undefined);
        this.#rollbackUnprojectedGitHubGrant(
          grant.id,
          activeGrantIdsBefore,
          value.connectionId,
          error,
        );
        throw error;
      }
    }

    assertRuntimeSignal(options.signal, "syncing GitHub evidence");
    try {
      await this.#githubRuntime.syncRepository({
        connectionId: value.connectionId,
        grantId: grant.id,
        idempotencyKey: `github_sync_${randomUUID()}`,
        includeChecks: true,
        ...(value.ref ? { ref: value.ref } : {}),
        signal: options.signal,
      });
    } catch (error) {
      // Provider failures are recorded by the canonical runtime; local
      // validation/storage failures still need an explicit degraded state.
      await this.#recordLocalSyncFailure(value.connectionId, error, grant.id);
      // Access denial can revoke the attempted grant during sync. Remove the
      // workspace proof only when that leaves no active grant under the same
      // connection. An existing repository grant must retain its proof.
      if (!this.#hasActiveGrantForConnection(value.connectionId)) {
        await this.#custody.github
          .withdrawFromWorkspace(value.connectionId)
          .catch((cleanupError: unknown) =>
            this.#recordLocalSyncFailure(value.connectionId, cleanupError),
          );
      }
      throw error;
    }
    assertRuntimeSignal(options.signal, "finishing GitHub repository grant");
    return this.getState({ signal: options.signal, liveAuthority: true });
  }

  #rollbackUnprojectedGitHubGrant(
    grantId: string,
    activeGrantIdsBefore: ReadonlySet<string>,
    connectionId: string,
    error: unknown,
  ): void {
    // A repeated attempt may resolve to an already-active deterministic grant.
    // That earlier decision is not ours to revoke merely because projection
    // recovery failed this time.
    if (!activeGrantIdsBefore.has(grantId)) {
      try {
        this.#repository.revokeGrant(
          grantId,
          new Date().toISOString(),
          `github_projection_rollback_${randomUUID()}`,
        );
      } catch {
        // Authority remains fail closed without a usable workspace projection;
        // health below makes the interrupted recovery visible and retryable.
      }
    }
    void this.#recordLocalSyncFailure(connectionId, error);
  }

  #hasActiveGrantForConnection(connectionId: string): boolean {
    return this.#repository
      .listGrants()
      .some(
        (grant) =>
          grant.connectionId === connectionId && grant.status === "active",
      );
  }

  async connectSupabase(
    accessToken: string,
    input: unknown,
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const projectRef = identifierInput(
      input,
      "projectRef",
      "Supabase project reference",
    );
    const connection = await this.#supabaseConnector.connectPersonalToken(
      accessToken,
      projectRef,
    );
    this.#supabaseRuntime.registerConnection(
      connection,
      `supabase_connect_${randomUUID()}`,
    );
    await this.#custody.supabase.projectToWorkspace(
      connection.profile.id,
      projectRef,
    );
    const grant = await this.#supabaseRuntime.grantProject({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: `supabase_grant_${randomUUID()}`,
      projectRef,
    });
    await this.#supabaseRuntime.syncProject({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: `supabase_sync_${randomUUID()}`,
    });
    return this.getState();
  }

  async connectCloudflare(
    apiToken: string,
    input: unknown,
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const accountId = identifierInput(
      input,
      "accountId",
      "Cloudflare account identifier",
    );
    const connection = await this.#cloudflareConnector.connectApiToken(
      apiToken,
      accountId,
    );
    this.#cloudflareRuntime.registerConnection(
      connection,
      `cloudflare_connect_${randomUUID()}`,
    );
    await this.#custody.cloudflare.projectToWorkspace(
      connection.profile.id,
      accountId,
    );
    const grant = await this.#cloudflareRuntime.grantAccount({
      accountId,
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: `cloudflare_grant_${randomUUID()}`,
    });
    await this.#cloudflareRuntime.syncAccount({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: `cloudflare_sync_${randomUUID()}`,
    });
    return this.getState();
  }

  /**
   * Sentry is a personal-token route, so the credential arrives through the
   * isolated secure key window exactly as Supabase and Cloudflare do, and the
   * workspace only receives a decryptable copy once the project is granted.
   */
  async connectSentry(
    accessToken: string,
    input: unknown,
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    if (!isRecord(input)) {
      throw new TypeError("A Sentry organisation and project are required.");
    }
    const organisationSlug = safeSlug(
      input["organisationSlug"],
      "Sentry organisation",
    );
    const projectSlug = safeSlug(input["projectSlug"], "Sentry project");
    const connection = await this.#sentryConnector.connectPersonalToken(
      accessToken,
      organisationSlug,
    );
    this.#sentryRuntime.registerConnection(
      connection,
      `sentry_connect_${randomUUID()}`,
    );
    await this.#custody.sentry.projectToWorkspace(
      connection.profile.id,
      organisationSlug,
    );
    const grant = await this.#sentryRuntime.grantProject({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      idempotencyKey: `sentry_grant_${randomUUID()}`,
      organisationSlug,
      projectSlug,
    });
    await this.#sentryRuntime.syncProject({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: `sentry_sync_${randomUUID()}`,
    });
    return this.getState();
  }

  /**
   * Notion connects through a browser authorisation rather than a pasted
   * token. Teyrin registers itself dynamically as a public client, so nobody
   * has to create an integration by hand, and the token is exchanged and
   * sealed in main without ever reaching the renderer.
   */
  async connectNotion(
    authorise: () => Promise<{
      readonly accessToken: string;
      readonly workspaceId?: string;
      readonly workspaceName?: string;
    }>,
    input: unknown,
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const requested = isRecord(input) ? input : {};
    const suppliedRoot = requested["rootId"];
    const rootId =
      typeof suppliedRoot === "string" && suppliedRoot.trim()
        ? (await import("@teyrin/notion-connector")).canonicalNotionPageId(
            suppliedRoot,
          )
        : undefined;
    // Reject an invalid renderer-supplied root before opening a browser or
    // asking Notion for any account authority.
    const authorisation = await authorise();
    const { accessToken } = authorisation;
    const chosenName =
      typeof requested["displayName"] === "string" &&
      requested["displayName"].trim()
        ? requested["displayName"]
        : authorisation.workspaceName;
    const displayName =
      typeof chosenName === "string" && chosenName.trim()
        ? boundedText(chosenName, 240, "Notion root name")
        : (rootId ?? "Notion workspace");
    const connection =
      await this.#notionConnector.connectAuthorisedSession(accessToken);
    this.#notionRuntime.registerConnection(
      connection.profile,
      `notion_connect_${randomUUID()}`,
    );
    await this.#custody.notion.projectToWorkspace(connection.profile.id);
    // OAuth proves the account, not a page-root grant. When no explicit page
    // URL/UUID was supplied, preserve the encrypted account connection and
    // return the canonical selecting-resources state without inventing
    // authority from Notion's workspace identifier.
    if (!rootId) return this.getState();
    const grant = this.#notionRuntime.grantRoot({
      classificationCeiling: "confidential",
      connectionId: connection.profile.id,
      displayName,
      idempotencyKey: `notion_grant_${randomUUID()}`,
      rootId,
    });
    await this.#notionRuntime.syncRoot({
      connectionId: connection.profile.id,
      grantId: grant.id,
      idempotencyKey: `notion_sync_${randomUUID()}`,
    });
    return this.getState();
  }

  async sync(
    input: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    assertRuntimeSignal(options.signal, "starting development sync");
    const { connectionId, grantId } = syncInput(input);
    try {
      await this.#syncGrant(connectionId, grantId, options.signal);
    } catch (error) {
      await this.#recordLocalSyncFailure(connectionId, error, grantId);
      throw error;
    }
    assertRuntimeSignal(options.signal, "finishing development sync");
    return this.getState({ signal: options.signal, liveAuthority: true });
  }

  async disconnect(input: unknown): Promise<DeveloperDesktopStateV1> {
    this.#assertOpen();
    const connectionId = connectionInput(input);
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === connectionId);
    if (!connection) {
      throw new TypeError("Development connection is unavailable.");
    }
    const revokedAt = new Date().toISOString();
    for (const grant of this.#repository
      .listGrants()
      .filter(
        (candidate) =>
          candidate.connectionId === connectionId &&
          candidate.status !== "revoked",
      )) {
      this.#repository.revokeGrant(
        grant.id,
        revokedAt,
        createDeveloperMutationIdempotencyKey("disconnect_grant"),
      );
    }
    if (connection.status !== "revoked") {
      this.#repository.revokeConnection(
        connectionId,
        revokedAt,
        createDeveloperMutationIdempotencyKey("disconnect_connection"),
      );
    }
    if (connection.provider === "github") {
      this.#invalidateGitHubDiscoveryCache(connectionId);
      this.#githubRepositorySnapshot = undefined;
      this.#githubDiscoveryCache = undefined;
      this.#githubDiscoveryConnectionId = undefined;
      this.#githubDiscoverySnapshot = undefined;
      this.#githubRepositoryFailure = undefined;
      this.#githubRepositoryRecovery = undefined;
    }
    await this.#withdrawCredential(connection).catch(() => undefined);
    await this.#removeCredential(connection);
    return this.getState();
  }

  async #withdrawCredential(
    connection: ReturnType<
      DeveloperIntelligenceRepository["listConnections"]
    >[number],
  ): Promise<void> {
    if (connection.provider === "github") {
      await this.#custody.github.withdrawFromWorkspace(connection.id);
    } else if (connection.provider === "supabase") {
      await this.#custody.supabase.withdrawFromWorkspace(connection.id);
    } else if (connection.provider === "cloudflare") {
      await this.#custody.cloudflare.withdrawFromWorkspace(connection.id);
    } else if (connection.provider === "notion") {
      await this.#custody.notion.withdrawFromWorkspace(connection.id);
    } else if (connection.provider === "sentry") {
      await this.#custody.sentry.withdrawFromWorkspace(connection.id);
    }
  }

  async #removeCredential(
    connection: ReturnType<
      DeveloperIntelligenceRepository["listConnections"]
    >[number],
  ): Promise<void> {
    if (connection.provider === "github") {
      await this.#githubConnector.revoke(connection);
    } else if (connection.provider === "supabase") {
      await this.#supabaseConnector.revoke(connection);
    } else if (connection.provider === "cloudflare") {
      await this.#cloudflareConnector.revoke(connection);
    } else if (connection.provider === "notion") {
      await this.#notionConnector.revoke(connection);
    } else if (connection.provider === "sentry") {
      await this.#sentryConnector.revoke(connection);
    } else {
      throw new TypeError(
        "This development connection is managed by its source screen.",
      );
    }
  }

  /**
   * Prunes retired snapshots and superseded index rows, truncates the WAL, and
   * reclaims unused SQLite pages cleanly.
   */
  pruneAndCheckpoint(
    options: { readonly vacuum?: boolean } = {},
  ): DeveloperStorageCompactionReportV1 {
    this.#assertOpen();
    return this.#repository.pruneAndCheckpoint(options);
  }

  /** Alias for `pruneAndCheckpoint` to reclaim developer-intelligence storage. */
  compactStorage(
    options: { readonly vacuum?: boolean } = {},
  ): DeveloperStorageCompactionReportV1 {
    return this.pruneAndCheckpoint(options);
  }

  /** Returns SQLite freelist and file-size metrics for `developer-intelligence.sqlite`. */
  getFreelistStats(): LocalStateFreelistStats {
    this.#assertOpen();
    return this.#repository.getFreelistStats();
  }

  /**
   * Checkpoints the WAL and runs `VACUUM` + `PRAGMA quick_check(1)` when
   * `developer-intelligence.sqlite` exceeds reclaimable-page bloat thresholds.
   */
  vacuumIfBloated(
    options?: LocalStateVacuumIfBloatedOptions,
  ): LocalStateVacuumIfBloatedReport {
    this.#assertOpen();
    return this.#repository.vacuumIfBloated(options);
  }

  start(): void {
    this.#assertOpen();
    if (this.#backgroundTimer) return;
    this.#backgroundTimer = setInterval(() => {
      if (this.#closed || this.#backgroundSync) return;
      const operation = this.#syncAllActiveGrants().catch(() => {
        // Per-connector health records remain the truthful failure projection.
      });
      this.#backgroundSync = operation;
      void operation.finally(() => {
        if (this.#backgroundSync === operation)
          this.#backgroundSync = undefined;
      });
    }, BACKGROUND_SYNC_INTERVAL_MS);
    this.#backgroundTimer.unref();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#startupCompactionTimer) {
      clearTimeout(this.#startupCompactionTimer);
      this.#startupCompactionTimer = undefined;
    }
    if (this.#backgroundTimer) clearInterval(this.#backgroundTimer);
    this.#backgroundTimer = undefined;
    const inFlight = this.#backgroundSync;
    if (inFlight) {
      void inFlight.finally(() => this.#store.close());
    } else {
      this.#store.close();
    }
  }

  #isGitHubGrantSyncFresh(grantId: string): boolean {
    const health = this.#repository.grantHealth(grantId);
    if (!health || health.status !== "ready" || !health.lastSuccessfulSyncAt) {
      return false;
    }
    const lastSyncMs = Date.parse(health.lastSuccessfulSyncAt);
    if (
      !Number.isFinite(lastSyncMs) ||
      Date.now() - lastSyncMs >= BACKGROUND_SYNC_FRESHNESS_MS
    ) {
      return false;
    }
    return this.#repository
      .listSnapshots()
      .some(
        (snapshot) =>
          snapshot.status === "complete" &&
          snapshot.components.some(
            (component) => component.resourceGrantId === grantId,
          ),
      );
  }

  async #syncAllActiveGrants(): Promise<void> {
    const targets = this.#repository
      .listGrants()
      .filter((grant) => grant.status === "active")
      .map((grant) => ({
        connectionId: grant.connectionId,
        grantId: grant.id,
      }));
    for (const target of targets) {
      if (this.#closed) return;
      try {
        await this.#syncGrant(target.connectionId, target.grantId, undefined, {
          skipFreshSync: true,
        });
      } catch (error) {
        // Provider errors are already projected into health by the connector
        // runtimes, but local commit/validation failures are not, and a silent
        // failure here would leave the workspace showing a healthy connection
        // whose evidence has quietly stopped advancing.
        await this.#recordLocalSyncFailure(
          target.connectionId,
          error,
          target.grantId,
        );
      }
    }
    if (!this.#closed) {
      this.#store.checkpointWal("TRUNCATE");
    }
  }

  async #recordLocalSyncFailure(
    connectionId: string,
    error: unknown,
    grantId?: string,
  ): Promise<void> {
    if (grantId && !this.#githubResourceFailures.has(grantId)) {
      this.#githubResourceFailures.set(grantId, "sync");
    }
    if (isConnectorProviderError(error)) return;
    try {
      const connection = this.#repository
        .listConnections()
        .find((candidate) => candidate.id === connectionId);
      if (!connection) return;
      if (grantId && connection.provider === "github") {
        const grant = this.#repository
          .listGrants()
          .find((candidate) => candidate.id === grantId);
        if (!grant || grant.connectionId !== connectionId) return;
        const previous = this.#repository.grantHealth(grant.id);
        const { GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION } =
          await import("@teyrin/contracts");
        this.#repository.recordGrantHealth(
          {
            checkedAt: new Date().toISOString(),
            connectionId,
            contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
            errorCode: "sync_failed",
            ...(previous?.lastSuccessfulSyncAt
              ? { lastSuccessfulSyncAt: previous.lastSuccessfulSyncAt }
              : {}),
            resourceGrantId: grant.id,
            status: grant.status === "revoked" ? "revoked" : "degraded",
          },
          `local_grant_sync_failure_${grant.id}_${randomUUID()}`,
        );
        return;
      }
      this.#repository.recordHealth(
        {
          checkedAt: new Date().toISOString(),
          connectionId,
          contractVersion: connection.contractVersion,
          errorCode: "configuration",
          status: "degraded",
        },
        createDeveloperMutationIdempotencyKey("local_sync_failure"),
      );
    } catch {
      // Health recording is best effort; it must never mask the original
      // failure or stop the remaining grants from syncing.
    }
  }

  async #syncGrant(
    connectionId: string,
    grantId: string,
    signal?: AbortSignal,
    options: { readonly skipFreshSync?: boolean } = {},
  ): Promise<void> {
    assertRuntimeSignal(signal, "resolving development sync target");
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === connectionId);
    const grant = this.#repository
      .listGrants()
      .find((candidate) => candidate.id === grantId);
    if (!connection || !grant || grant.connectionId !== connection.id) {
      throw new TypeError("Development sync target is unavailable.");
    }
    const idempotencyKey = `${connection.provider}_sync_${randomUUID()}`;
    if (connection.provider === "github") {
      await this.repairGitHubWorkspaceProjections({
        connectionId,
        grantId,
        signal,
        ...(options.skipFreshSync ? { skipFreshSync: true } : {}),
      });
      const repairedGrant = this.#repository
        .listGrants()
        .find((candidate) => candidate.id === grantId);
      // Three different causes used to share one sentence, so a failure here
      // said only that something was wrong - not which thing, and not what
      // would fix it. The reason is already recorded; it just was not read.
      const recordedFailure = this.#githubResourceFailures.get(grantId);
      if (!repairedGrant) {
        throw new TypeError(
          "This repository is no longer granted to this workspace. Reconnect it from Connectors.",
        );
      }
      if (repairedGrant.status !== "active") {
        throw new TypeError(
          `This repository's grant is ${repairedGrant.status}, so it cannot be read. Reconnect it from Connectors.`,
        );
      }
      if (recordedFailure) {
        throw new TypeError(githubFailureMessage(recordedFailure));
      }
      this.#githubResourceFailures.delete(grantId);
    } else if (connection.provider === "supabase") {
      await this.#supabaseRuntime.syncProject({
        connectionId,
        grantId,
        idempotencyKey,
      });
    } else if (connection.provider === "cloudflare") {
      await this.#cloudflareRuntime.syncAccount({
        connectionId,
        grantId,
        idempotencyKey,
      });
    } else if (connection.provider === "notion") {
      await this.#notionRuntime.syncRoot({
        connectionId,
        grantId,
        idempotencyKey,
      });
    } else if (connection.provider === "sentry") {
      await this.#sentryRuntime.syncProject({
        connectionId,
        grantId,
        idempotencyKey,
      });
    } else {
      throw new TypeError(
        "This development connection is refreshed by its source screen.",
      );
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Development runtime is closed.");
  }
}

async function createDeveloperKeyProvider(path: string): Promise<{
  readonly getProfileKey: () => {
    readonly key: Uint8Array;
    readonly keyId: string;
  };
}> {
  let key: Buffer;
  try {
    key = Buffer.from(
      safeStorage.decryptString(await readFile(path)),
      "base64",
    );
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    key = randomBytes(32);
    // Write through a temporary file and rename. A crash part-way through a
    // direct write would leave a truncated key file that no longer decrypts,
    // and a decrypt failure is deliberately fatal rather than regenerated, so
    // a partial write would make the workspace permanently unopenable.
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(
      temporaryPath,
      safeStorage.encryptString(key.toString("base64")),
      { mode: 0o600 },
    );
    await rename(temporaryPath, path);
  }
  if (key.length !== 32) throw new Error("Developer state key is invalid.");
  return {
    getProfileKey: () => ({
      key: new Uint8Array(key),
      keyId: `developer-${path.length}`,
    }),
  };
}

function githubGrantInput(value: unknown): {
  readonly connectionId: string;
  readonly providerRepositoryId: string;
  readonly ref?: string;
} {
  if (!isRecord(value))
    throw new TypeError("GitHub resource selection is invalid.");
  const allowed = new Set(["connectionId", "providerRepositoryId", "ref"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new TypeError(
      "GitHub resource selection contains unsupported fields.",
    );
  }
  const connectionId = safeIdentifier(
    value.connectionId,
    "GitHub connection id",
  );
  const providerRepositoryId = safeIdentifier(
    value.providerRepositoryId,
    "GitHub repository id",
  );
  const ref =
    typeof value.ref === "string" && value.ref.trim()
      ? boundedText(value.ref, 255, "Git ref")
      : undefined;
  return { connectionId, providerRepositoryId, ...(ref ? { ref } : {}) };
}

function syncInput(value: unknown): {
  readonly connectionId: string;
  readonly grantId: string;
} {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !["connectionId", "grantId"].includes(key))
  ) {
    throw new TypeError("Development sync request is invalid.");
  }
  return {
    connectionId: safeIdentifier(
      value.connectionId,
      "Development connection id",
    ),
    grantId: safeIdentifier(value.grantId, "Development grant id"),
  };
}

function connectionInput(value: unknown): string {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    !("connectionId" in value)
  ) {
    throw new TypeError("Development disconnect request is invalid.");
  }
  return safeIdentifier(value.connectionId, "Development connection id");
}

function identifierInput(value: unknown, key: string, label: string): string {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !(key in value)) {
    throw new TypeError(`${label} input is invalid.`);
  }
  return safeIdentifier(value[key], label);
}

function safeIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function boundedText(value: string, maximum: number, label: string): string {
  const result = value.trim();
  if (!result || result.length > maximum || /[\r\n\0]/.test(result)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return result;
}

/** Provider slugs are lower-case and bounded, matching the connectors. */
function safeSlug(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) {
    throw new TypeError(`${label} slug is invalid.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}

/**
 * Provider-side failures already carry a typed health projection written by the
 * connector runtime, so only local failures need a health record here.
 */
function isConnectorProviderError(value: unknown): boolean {
  return (
    value instanceof Error &&
    [
      "CloudflareConnectorError",
      "GitHubConnectorError",
      "NotionConnectorError",
      "SentryConnectorError",
      "SupabaseConnectorError",
    ].includes(value.name)
  );
}

/** Turns a recorded GitHub failure into the repair a person can actually make. */
export function githubFailureMessage(
  reason: "identity" | "installation" | "permission" | "projection" | "sync",
): string {
  switch (reason) {
    case "identity":
      return "The GitHub account this connection was made with no longer resolves. Sign in to GitHub again from Connectors.";
    case "installation":
      return "The Teyrin GitHub App is no longer installed for this repository. Grant it access again on GitHub, then reconnect.";
    case "permission":
      return "The GitHub App installation no longer has permission to read this repository. Review its repository access on GitHub.";
    case "projection":
      return "This repository's local records could not be repaired. Disconnect and reconnect it from Connectors.";
    case "sync":
      return "GitHub refused the last read of this repository. Check the repository still exists and is reachable, then try again.";
  }
}
