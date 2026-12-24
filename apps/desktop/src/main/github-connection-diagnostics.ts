import { createHash } from "node:crypto";

import type { DeveloperConnectionStatusV1 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

export const GITHUB_CONNECTION_DIAGNOSIS_VERSION =
  "github_connection_diagnosis_v1" as const;

export type GitHubAccountStateV1 =
  "reauthorisation_required" | "revoked" | "signed_in";

export type GitHubDiscoveryStateV1 =
  "degraded" | "install_app" | "ready" | "reauthorise" | "select_repositories";

export type GitHubRepositoryRecoveryActionV1 =
  | "approve"
  | "manage_installation"
  | "none"
  | "reauthorise"
  | "refresh"
  | "refresh_permission"
  | "repair_projection";

export interface DeveloperGitHubRepositoryStateV1 {
  readonly approved: boolean;
  readonly available: boolean;
  readonly connectionId: string;
  readonly defaultBranch?: string;
  readonly displayName: string;
  readonly evidence: "complete" | "missing" | "stale";
  readonly grantId?: string;
  readonly lastSuccessfulSyncAt?: string;
  readonly permission: "active" | "unavailable";
  readonly private: boolean;
  readonly projection: "invalid" | "missing" | "present";
  readonly providerRepositoryId: string;
  readonly readable: boolean;
  readonly recovery: GitHubRepositoryRecoveryActionV1;
}

export interface DeveloperGitHubStateV1 {
  readonly account:
    | {
        readonly authType: "oauth_device" | "personal_token";
        readonly connectionId: string;
        readonly connectionStatus: DeveloperConnectionStatusV1;
        readonly credentialExpiresAt?: string;
        readonly credentialKind?: "device_access_token" | "fine_grained_pat";
        readonly displayIdentity: string;
        readonly providerPrincipalFingerprint?: string;
        readonly state: GitHubAccountStateV1;
      }
    | undefined;
  readonly discovery: {
    readonly approvedRepositoryCount: number;
    readonly checkedAt?: string;
    readonly exposedRepositoryCount: number;
    readonly installationCount: number;
    readonly repositoriesPerInstallation: readonly {
      readonly installationFingerprint: string;
      readonly repositoryCount: number;
    }[];
    readonly readableRepositoryCount: number;
    readonly refreshing?: boolean;
    readonly resetAvailable: boolean;
    readonly stale?: boolean;
    readonly state: GitHubDiscoveryStateV1;
  };
  readonly repositories: readonly DeveloperGitHubRepositoryStateV1[];
}

export interface SafeGitHubConnectionDiagnosisV1 {
  readonly account?: {
    readonly authType: "oauth_device" | "personal_token";
    readonly connectionFingerprint: string;
    readonly connectionStatus: DeveloperConnectionStatusV1;
    readonly credentialExpiresAt?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly providerPrincipalFingerprint?: string;
    readonly state: GitHubAccountStateV1;
  };
  readonly discovery: DeveloperGitHubStateV1["discovery"];
  readonly generatedAt: string;
  readonly repositories: readonly {
    readonly approved: boolean;
    readonly available: boolean;
    readonly connectionFingerprint: string;
    readonly displayName: string;
    readonly evidence: DeveloperGitHubRepositoryStateV1["evidence"];
    readonly grantFingerprint?: string;
    readonly lastSuccessfulSyncAt?: string;
    readonly permission: DeveloperGitHubRepositoryStateV1["permission"];
    readonly private: boolean;
    readonly projection: DeveloperGitHubRepositoryStateV1["projection"];
    readonly readable: boolean;
    readonly recovery: GitHubRepositoryRecoveryActionV1;
    readonly repositoryFingerprint: string;
  }[];
  readonly version: typeof GITHUB_CONNECTION_DIAGNOSIS_VERSION;
}

/**
 * Produces the only GitHub diagnosis shape allowed to cross into the renderer.
 *
 * Connection, grant and provider resource identifiers are fingerprinted. The
 * allowlist deliberately has no place for scope, credentials, provider errors,
 * source content, provider URLs or local paths.
 */
export function safeGitHubConnectionDiagnosis(
  state: DeveloperGitHubStateV1,
  now = new Date(),
): SafeGitHubConnectionDiagnosisV1 {
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError("GitHub diagnosis time is invalid.");
  }
  return {
    ...(state.account
      ? {
          account: {
            authType: state.account.authType,
            connectionFingerprint: safeGitHubIdentifierFingerprint(
              state.account.connectionId,
            ),
            connectionStatus: state.account.connectionStatus,
            ...(state.account.credentialExpiresAt
              ? { credentialExpiresAt: state.account.credentialExpiresAt }
              : {}),
            ...(state.account.credentialKind
              ? { credentialKind: state.account.credentialKind }
              : {}),
            ...(state.account.providerPrincipalFingerprint
              ? {
                  providerPrincipalFingerprint:
                    state.account.providerPrincipalFingerprint,
                }
              : {}),
            state: state.account.state,
          },
        }
      : {}),
    discovery: { ...state.discovery },
    generatedAt: now.toISOString(),
    repositories: state.repositories.map((repository) => ({
      approved: repository.approved,
      available: repository.available,
      connectionFingerprint: safeGitHubIdentifierFingerprint(
        repository.connectionId,
      ),
      displayName: repository.displayName,
      evidence: repository.evidence,
      ...(repository.grantId
        ? {
            grantFingerprint: safeGitHubIdentifierFingerprint(
              repository.grantId,
            ),
          }
        : {}),
      ...(repository.lastSuccessfulSyncAt
        ? { lastSuccessfulSyncAt: repository.lastSuccessfulSyncAt }
        : {}),
      permission: repository.permission,
      private: repository.private,
      projection: repository.projection,
      readable: repository.readable,
      recovery: repository.recovery,
      repositoryFingerprint: safeGitHubIdentifierFingerprint(
        repository.providerRepositoryId,
      ),
    })),
    version: GITHUB_CONNECTION_DIAGNOSIS_VERSION,
  };
}

export function serialiseSafeGitHubConnectionDiagnosis(
  state: DeveloperGitHubStateV1,
  now = new Date(),
): string {
  return JSON.stringify(safeGitHubConnectionDiagnosis(state, now), null, 2);
}

export function safeGitHubIdentifierFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 24);
}
