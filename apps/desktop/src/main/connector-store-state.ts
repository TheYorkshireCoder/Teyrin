import type {
  ConnectorLifecycleStateV2,
  ConnectorProviderV2,
  ConnectorRecoveryActionV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type { DeveloperConnectorStateV2 } from "@teyrin/developer-intelligence" with {
  "resolution-mode": "import",
};

/** The complete allow-list that may cross from Electron main to the Store. */
export interface DeveloperConnectorStoreStateV1 {
  readonly accounts: readonly {
    readonly displayIdentity: string;
    readonly id: string;
    readonly provider: ConnectorProviderV2;
    readonly status:
      "connected" | "degraded" | "reconnect_required" | "revoked";
  }[];
  readonly grants: readonly {
    readonly connectionId: string;
    readonly displayName: string;
    readonly id: string;
    readonly provider: ConnectorProviderV2;
    readonly resourceKind: string;
    readonly status: "active" | "revoked";
  }[];
  readonly health: readonly {
    readonly checkedAt: string;
    readonly connectionId: string;
    readonly error?: {
      readonly recoveryAction: ConnectorRecoveryActionV2;
      readonly safeMessage: string;
    };
    readonly lastSuccessfulSyncAt?: string;
    readonly lifecycle: ConnectorLifecycleStateV2;
    readonly provider: ConnectorProviderV2;
    readonly resourceCount: number;
  }[];
}

export function safeConnectorStoreState(
  state: DeveloperConnectorStateV2,
): DeveloperConnectorStoreStateV1 {
  return {
    accounts: state.accounts.map((account) => ({
      displayIdentity: account.displayIdentity,
      id: account.id,
      provider: account.provider,
      status: account.status,
    })),
    grants: state.grants.map((grant) => ({
      connectionId: grant.connectionId,
      displayName: grant.displayName,
      id: grant.id,
      provider: grant.provider,
      resourceKind: grant.resourceKind,
      status: grant.status,
    })),
    health: state.health.map((health) => ({
      checkedAt: health.checkedAt,
      connectionId: health.connectionId,
      ...(health.error
        ? {
            error: {
              recoveryAction: health.error.recoveryAction,
              safeMessage: health.error.safeMessage,
            },
          }
        : {}),
      ...(health.lastSuccessfulSyncAt
        ? { lastSuccessfulSyncAt: health.lastSuccessfulSyncAt }
        : {}),
      lifecycle: health.lifecycle,
      provider: health.provider,
      resourceCount: health.resourceCount,
    })),
  };
}

/** One status per account, whatever the provider. */
export type ConnectionStatusV1 = "connected" | "error" | "needs_reauth";

/**
 * The single connection record the renderer and the chat tools see: one per
 * provider account, with one status. It replaces the separate account,
 * grant and health projections the Store used to combine itself.
 */
export interface ConnectionSummaryV1 {
  readonly connectionId: string;
  /** A safe sentence about what needs doing, when something does. */
  readonly detail?: string;
  readonly displayIdentity: string;
  readonly lastSyncedAt?: string;
  /** The finer state the Store labels ("Choose resources", "Syncing"). */
  readonly lifecycle: ConnectorLifecycleStateV2;
  readonly provider: ConnectorProviderV2;
  readonly resources: readonly {
    readonly displayName: string;
    readonly id: string;
    readonly kind: string;
  }[];
  readonly status: ConnectionStatusV1;
}

/** What the GitHub projection contributes; see `DeveloperGitHubStateV1`. */
export interface GitHubAccountSummaryInputV1 {
  readonly account?: {
    readonly connectionId: string;
    readonly displayIdentity: string;
    readonly state: string;
  };
  readonly discovery: {
    readonly readableRepositoryCount: number;
    readonly refreshing?: boolean;
    readonly state: string;
  };
}

export function summariseConnections(input: {
  readonly developer?: DeveloperConnectorStoreStateV1;
  readonly github?: GitHubAccountSummaryInputV1;
  readonly google?: DeveloperConnectorStoreStateV1;
}): readonly ConnectionSummaryV1[] {
  const summaries: ConnectionSummaryV1[] = [];
  for (const state of [input.developer, input.google]) {
    if (!state) continue;
    const providers = new Set(
      state.accounts.map((account) => account.provider),
    );
    for (const provider of providers) {
      // GitHub's account is chosen once in main from canonical facts; every
      // other provider keeps its single current account.
      const account =
        provider === "github"
          ? state.accounts.find(
              (candidate) =>
                candidate.id === input.github?.account?.connectionId,
            )
          : state.accounts
              .filter(
                (candidate) =>
                  candidate.provider === provider &&
                  candidate.status !== "revoked",
              )
              .at(-1);
      if (!account) continue;
      const health = state.health.find(
        (candidate) => candidate.connectionId === account.id,
      );
      const lifecycle =
        provider === "github" && input.github
          ? githubLifecycle(input.github)
          : (health?.lifecycle ??
            (account.status === "reconnect_required"
              ? "reconnect_required"
              : "connected_no_resources"));
      const detail =
        provider === "github" && input.github
          ? githubDetail(input.github)
          : health?.error?.safeMessage;
      summaries.push({
        connectionId: account.id,
        ...(detail ? { detail } : {}),
        displayIdentity: account.displayIdentity,
        ...(health?.lastSuccessfulSyncAt
          ? { lastSyncedAt: health.lastSuccessfulSyncAt }
          : {}),
        lifecycle,
        provider,
        resources: state.grants
          .filter(
            (grant) =>
              grant.connectionId === account.id && grant.status === "active",
          )
          .map((grant) => ({
            displayName: grant.displayName,
            id: grant.id,
            kind: grant.resourceKind,
          })),
        status: statusFor(lifecycle),
      });
    }
  }
  return summaries;
}

export function statusFor(
  lifecycle: ConnectorLifecycleStateV2,
): ConnectionStatusV1 {
  if (lifecycle === "reconnect_required" || lifecycle === "revoked")
    return "needs_reauth";
  if (lifecycle === "degraded") return "error";
  return "connected";
}

function githubLifecycle(
  github: GitHubAccountSummaryInputV1,
): ConnectorLifecycleStateV2 {
  if (github.account?.state === "revoked") return "revoked";
  if (
    github.account?.state === "reauthorisation_required" ||
    github.discovery.state === "reauthorise"
  )
    return "reconnect_required";
  // The first repository check after sign-in reports "degraded" until it
  // finishes; show that as syncing, not as a fault needing attention.
  if (github.discovery.state === "degraded")
    return github.discovery.refreshing === true ? "syncing" : "degraded";
  return github.discovery.readableRepositoryCount > 0
    ? "ready"
    : "connected_no_resources";
}

function githubDetail(github: GitHubAccountSummaryInputV1): string | undefined {
  switch (github.discovery.state) {
    case "install_app":
      return "Install the Teyrin GitHub app to choose repositories.";
    case "select_repositories":
      return "Choose which repositories Teyrin may read on GitHub.";
    case "reauthorise":
      return "Sign in to GitHub again.";
    case "degraded":
      return "GitHub could not be reached; try Refresh connections.";
    default:
      return undefined;
  }
}
