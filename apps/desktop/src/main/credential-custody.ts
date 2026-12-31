import type { CloudConnectorTokenAuthorityV1 } from "./cloud-connector-token-vault.js";

/**
 * Connect once, re-wrap per grant.
 *
 * Per ADR-0033 as amended. The authoritative credential is sealed under an
 * account binding that only this process reads. Granting a workspace access
 * re-wraps that credential under the workspace's own binding, so each
 * workspace's copy stays cryptographically sealed to it and a workspace with no
 * grant has no decryptable copy at all.
 *
 * The connector sees one broker. Stores land in the account vault, reads come
 * from the workspace vault, and revocation clears both, so a connector cannot
 * accidentally read a credential the workspace was never granted.
 */

export interface CredentialVaultPair<Broker> {
  readonly account: Broker;
  readonly workspace: Broker;
}

/** The credential kind is needed again to re-wrap, so it is remembered here. */
type GitHubKind = "device_access_token" | "fine_grained_pat";

interface GitHubTokenRecord {
  readonly accessToken: string;
  readonly clientId?: string;
  readonly credentialKind?: GitHubKind;
  readonly expiresAt?: string;
  readonly refreshToken?: string;
}

interface GitHubStoreInput {
  readonly accessToken: string;
  readonly clientId?: string;
  readonly connectionId: string;
  readonly credentialKind: GitHubKind;
  readonly expiresAt?: string;
  readonly refreshToken?: string;
}

interface GitHubCredentialVaultLike {
  issueGitHubAccessToken(input: {
    readonly connectionId: string;
  }): Promise<GitHubTokenRecord>;
  revokeGitHubCredential(connectionId: string): Promise<void>;
  storeGitHubCredential(input: GitHubStoreInput): Promise<void>;
}

export interface GitHubBrokerLike extends GitHubCredentialVaultLike {
  issueGitHubDiscoveryAccessToken(input: {
    readonly connectionId: string;
  }): Promise<GitHubTokenRecord>;
}

export interface SupabaseBrokerLike {
  issueSupabaseAccessToken(input: {
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeSupabaseCredential(connectionId: string): Promise<void>;
  storeSupabaseCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<void>;
}

export interface NotionBrokerLike {
  issueNotionAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeNotionCredential(connectionId: string): Promise<void>;
  storeNotionCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }): Promise<void>;
}

export interface SentryBrokerLike {
  issueSentryAccessToken(input: {
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<{ readonly accessToken: string }>;
  revokeSentryCredential(connectionId: string): Promise<void>;
  storeSentryCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<void>;
}

export interface CloudflareBrokerLike {
  issueCloudflareApiToken(input: {
    readonly accountId: string;
    readonly connectionId: string;
  }): Promise<{ readonly apiToken: string }>;
  revokeCloudflareCredential(connectionId: string): Promise<void>;
  storeCloudflareCredential(input: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly connectionId: string;
  }): Promise<void>;
}

/** Shared dual-vault base enforcing workspace-first revocation and projection. */
abstract class DualVaultCustody<Broker> {
  protected readonly vaults: CredentialVaultPair<Broker>;

  constructor(vaults: CredentialVaultPair<Broker>) {
    this.vaults = vaults;
  }

  protected async revokeBoth(
    revoke: (broker: Broker) => Promise<void>,
  ): Promise<void> {
    await revoke(this.vaults.workspace);
    await revoke(this.vaults.account);
  }

  protected async projectFromAccount<Issued>(
    issueFromAccount: (account: Broker) => Promise<Issued>,
    storeInWorkspace: (workspace: Broker, issued: Issued) => Promise<void>,
  ): Promise<void> {
    const issued = await issueFromAccount(this.vaults.account);
    await storeInWorkspace(this.vaults.workspace, issued);
  }
}

export class GitHubCustody
  extends DualVaultCustody<GitHubCredentialVaultLike>
  implements GitHubBrokerLike
{
  readonly #cloudTokenAuthority?: CloudConnectorTokenAuthorityV1;
  readonly #kinds = new Map<string, GitHubKind>();

  constructor(
    vaults: CredentialVaultPair<GitHubCredentialVaultLike>,
    cloudTokenAuthority?: CloudConnectorTokenAuthorityV1,
  ) {
    super(vaults);
    this.#cloudTokenAuthority = cloudTokenAuthority;
  }

  async storeGitHubCredential(input: GitHubStoreInput): Promise<void> {
    this.#kinds.set(input.connectionId, input.credentialKind);
    await this.vaults.account.storeGitHubCredential(input);
  }

  async issueGitHubAccessToken(input: {
    readonly connectionId: string;
  }): Promise<GitHubTokenRecord> {
    // The workspace copy is the capability proof: without an exact workspace
    // projection this read must fail. Once that proof exists, the account copy
    // is authoritative for rotating GitHub App credentials. GitHub access and
    // refresh tokens rotate independently of workspace grants, and returning
    // the older projected token is what previously forced an unnecessary sign
    // in every eight hours.
    await this.vaults.workspace.issueGitHubAccessToken(input);
    const promotedId =
      await this.#cloudTokenAuthority?.resolvePromotedConnectorId({
        connectionId: input.connectionId,
        connectorId: "github",
      });
    if (promotedId && this.#cloudTokenAuthority) {
      const cloud = await this.#cloudTokenAuthority.getAccessToken(promotedId);
      // Omit `refreshToken` so GitHubConnector never calls GitHub's refresh
      // endpoint locally with a stale local refresh token while promoted.
      return {
        accessToken: cloud.accessToken,
        credentialKind: "device_access_token",
        expiresAt: cloud.expiresAt,
      };
    }
    return this.vaults.account.issueGitHubAccessToken(input);
  }

  /**
   * Account-owned authentication and repository discovery credential.
   *
   * This path never proves repository-content authority. The GitHub connector
   * confines it to sign-in, reauthorisation and installation-scoped resource
   * discovery; content reads continue through `issueGitHubAccessToken`, which
   * first requires this workspace's cryptographic projection.
   */
  async issueGitHubDiscoveryAccessToken(input: {
    readonly connectionId: string;
  }): Promise<GitHubTokenRecord> {
    const promotedId =
      await this.#cloudTokenAuthority?.resolvePromotedConnectorId({
        connectionId: input.connectionId,
        connectorId: "github",
      });
    if (promotedId && this.#cloudTokenAuthority) {
      const cloud = await this.#cloudTokenAuthority.getAccessToken(promotedId);
      return {
        accessToken: cloud.accessToken,
        credentialKind: "device_access_token",
        expiresAt: cloud.expiresAt,
      };
    }
    return this.vaults.account.issueGitHubAccessToken(input);
  }

  /** Reads the raw local account credential without cloud redirection (for handback/metadata). */
  readLocalAccountCredential(connectionId: string): Promise<GitHubTokenRecord> {
    return this.vaults.account.issueGitHubAccessToken({ connectionId });
  }

  async revokeGitHubCredential(connectionId: string): Promise<void> {
    this.#kinds.delete(connectionId);
    await this.revokeBoth((b) => b.revokeGitHubCredential(connectionId));
  }

  /**
   * Main-only credential metadata for truthful health and diagnosis.
   *
   * The reusable token remains inside this class. Only its kind and expiry may
   * cross to the desktop runtime; the renderer never receives token text,
   * refresh material or a secret-store reference.
   */
  async accountCredentialMetadata(connectionId: string): Promise<{
    readonly credentialKind: GitHubKind;
    readonly expiresAt?: string;
  }> {
    const credential = await this.vaults.account.issueGitHubAccessToken({
      connectionId,
    });
    return {
      credentialKind: this.#resolveKind(connectionId, credential),
      ...(credential.expiresAt ? { expiresAt: credential.expiresAt } : {}),
    };
  }

  /**
   * Stages a same-principal replacement credential under the chosen canonical
   * connection. The caller must verify both numeric provider principals first.
   * Source cleanup is deliberately separate and happens only after authority,
   * projection and replacement evidence have committed.
   */
  async stageAccountCredential(
    sourceConnectionId: string,
    canonicalConnectionId: string,
  ): Promise<void> {
    if (sourceConnectionId === canonicalConnectionId) {
      await this.accountCredentialMetadata(canonicalConnectionId);
      return;
    }
    const credential = await this.vaults.account.issueGitHubAccessToken({
      connectionId: sourceConnectionId,
    });
    const credentialKind = this.#resolveKind(sourceConnectionId, credential);
    this.#kinds.set(canonicalConnectionId, credentialKind);
    await this.vaults.account.storeGitHubCredential(
      this.#toStoreInput(canonicalConnectionId, credential, credentialKind),
    );
  }

  /** Called when a workspace is granted a resource under this connection. */
  projectToWorkspace(connectionId: string): Promise<void> {
    return this.projectFromAccount(
      (account) => account.issueGitHubAccessToken({ connectionId }),
      (workspace, credential) =>
        workspace.storeGitHubCredential(
          this.#toStoreInput(
            connectionId,
            credential,
            this.#resolveKind(connectionId, credential),
          ),
        ),
    );
  }

  /**
   * Whether this exact workspace already holds the cryptographic grant proof.
   *
   * This checks only the workspace vault. It never falls through to the
   * account credential, because account authentication is not repository
   * content authority. Corrupt or wrongly-bound envelopes remain errors rather
   * than being mistaken for an absent projection and silently overwritten.
   */
  async hasWorkspaceProjection(connectionId: string): Promise<boolean> {
    try {
      await this.vaults.workspace.issueGitHubAccessToken({ connectionId });
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "SecretBrokerError" &&
        "code" in error &&
        error.code === "credential_missing"
      ) {
        return false;
      }
      throw error;
    }
  }

  /** Called when the workspace's last grant under this connection is revoked. */
  withdrawFromWorkspace(connectionId: string): Promise<void> {
    return this.vaults.workspace.revokeGitHubCredential(connectionId);
  }

  #resolveKind(
    connectionId: string,
    credential: GitHubTokenRecord,
  ): GitHubKind {
    return (
      credential.credentialKind ??
      this.#kinds.get(connectionId) ??
      "fine_grained_pat"
    );
  }

  #toStoreInput(
    connectionId: string,
    credential: GitHubTokenRecord,
    credentialKind: GitHubKind,
  ): GitHubStoreInput {
    return {
      accessToken: credential.accessToken,
      ...(credential.clientId ? { clientId: credential.clientId } : {}),
      connectionId,
      credentialKind,
      ...(credential.expiresAt ? { expiresAt: credential.expiresAt } : {}),
      ...(credential.refreshToken
        ? { refreshToken: credential.refreshToken }
        : {}),
    };
  }
}

export class SupabaseCustody
  extends DualVaultCustody<SupabaseBrokerLike>
  implements SupabaseBrokerLike
{
  storeSupabaseCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<void> {
    return this.vaults.account.storeSupabaseCredential(input);
  }

  issueSupabaseAccessToken(input: {
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<{ readonly accessToken: string }> {
    return this.vaults.workspace.issueSupabaseAccessToken(input);
  }

  revokeSupabaseCredential(connectionId: string): Promise<void> {
    return this.revokeBoth((b) => b.revokeSupabaseCredential(connectionId));
  }

  projectToWorkspace(connectionId: string, projectRef: string): Promise<void> {
    return this.projectFromAccount(
      (a) => a.issueSupabaseAccessToken({ connectionId, projectRef }),
      (w, { accessToken }) =>
        w.storeSupabaseCredential({ accessToken, connectionId, projectRef }),
    );
  }

  withdrawFromWorkspace(connectionId: string): Promise<void> {
    return this.vaults.workspace.revokeSupabaseCredential(connectionId);
  }
}

export class CloudflareCustody
  extends DualVaultCustody<CloudflareBrokerLike>
  implements CloudflareBrokerLike
{
  storeCloudflareCredential(input: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly connectionId: string;
  }): Promise<void> {
    return this.vaults.account.storeCloudflareCredential(input);
  }

  issueCloudflareApiToken(input: {
    readonly accountId: string;
    readonly connectionId: string;
  }): Promise<{ readonly apiToken: string }> {
    return this.vaults.workspace.issueCloudflareApiToken(input);
  }

  revokeCloudflareCredential(connectionId: string): Promise<void> {
    return this.revokeBoth((b) => b.revokeCloudflareCredential(connectionId));
  }

  projectToWorkspace(connectionId: string, accountId: string): Promise<void> {
    return this.projectFromAccount(
      (a) => a.issueCloudflareApiToken({ accountId, connectionId }),
      (w, { apiToken }) =>
        w.storeCloudflareCredential({ accountId, apiToken, connectionId }),
    );
  }

  withdrawFromWorkspace(connectionId: string): Promise<void> {
    return this.vaults.workspace.revokeCloudflareCredential(connectionId);
  }
}

export class SentryCustody
  extends DualVaultCustody<SentryBrokerLike>
  implements SentryBrokerLike
{
  storeSentryCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<void> {
    return this.vaults.account.storeSentryCredential(input);
  }

  issueSentryAccessToken(input: {
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<{ readonly accessToken: string }> {
    return this.vaults.workspace.issueSentryAccessToken(input);
  }

  revokeSentryCredential(connectionId: string): Promise<void> {
    return this.revokeBoth((b) => b.revokeSentryCredential(connectionId));
  }

  projectToWorkspace(
    connectionId: string,
    organisationSlug: string,
  ): Promise<void> {
    return this.projectFromAccount(
      (a) => a.issueSentryAccessToken({ connectionId, organisationSlug }),
      (w, { accessToken }) =>
        w.storeSentryCredential({
          accessToken,
          connectionId,
          organisationSlug,
        }),
    );
  }

  withdrawFromWorkspace(connectionId: string): Promise<void> {
    return this.vaults.workspace.revokeSentryCredential(connectionId);
  }
}

export class NotionCustody
  extends DualVaultCustody<NotionBrokerLike>
  implements NotionBrokerLike
{
  storeNotionCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }): Promise<void> {
    return this.vaults.account.storeNotionCredential(input);
  }

  issueNotionAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{ readonly accessToken: string }> {
    return this.vaults.workspace.issueNotionAccessToken(input);
  }

  revokeNotionCredential(connectionId: string): Promise<void> {
    return this.revokeBoth((b) => b.revokeNotionCredential(connectionId));
  }

  projectToWorkspace(connectionId: string): Promise<void> {
    return this.projectFromAccount(
      (a) => a.issueNotionAccessToken({ connectionId }),
      (w, { accessToken }) =>
        w.storeNotionCredential({ accessToken, connectionId }),
    );
  }

  withdrawFromWorkspace(connectionId: string): Promise<void> {
    return this.vaults.workspace.revokeNotionCredential(connectionId);
  }
}
