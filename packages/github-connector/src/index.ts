import { createHash, randomUUID } from "node:crypto";

import {
  DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
  DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
  GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
  assertCanonicalScopeV2,
  assertConnectionProfileV1,
  assertResourceGrantV1,
  githubConnectionMayAttemptDiscoveryV1,
  githubConnectionMayBeReauthorisedV1,
  githubConnectionMayResolveReadAuthorityV1,
  type CanonicalScopeV2,
  type ConnectionCapabilityManifestV1,
  type ConnectionProfileV1,
  type ConnectorPermissionSnapshotV1,
  type DeveloperConnectorHealthV1,
  type DeveloperConnectorSyncCursorV1,
  type DeveloperEvidenceKindV1,
  type EvidenceEnvelopeV1,
  type EvidenceTruncationV1,
  type GitHubRepositoryGrantHealthErrorCodeV1,
  type GitHubRepositoryGrantHealthV1,
  type ResourceGrantV1,
  type SnapshotIdentityV1,
} from "@teyrin/contracts";
import {
  DeveloperIntelligenceError,
  developerCapabilityManifestHashV1,
  developerPermissionSnapshotHashV1,
  type DeveloperEvidenceEntryV1,
  type DeveloperEvidenceGenerationV1,
  type DeveloperEvidencePayloadV1,
  type DeveloperIntelligenceRepository,
  type DeveloperReadAuthorityV1,
} from "@teyrin/developer-intelligence";
import { stableJson } from "@teyrin/local-state";

import { extractTarGz } from "./archive.js";
import {
  GitHubTransportV2,
  type GitHubTransportRepositoryV1,
} from "./transport-v2.js";

export {
  GitHubConnectorAdapterV2,
  createGitHubConnectorManifestV2,
  type GitHubConnectorAdapterV2Options,
} from "./connection-fabric-v2.js";
export type {
  GitHubCheckRunsV1,
  GitHubCheckRunV1,
  GitHubCodeHitV1,
  GitHubFileV1,
  GitHubIssueSummaryV1,
  GitHubPullRequestV1,
  GitHubTransportV2,
  GitHubWorkflowRunV1,
} from "./transport-v2.js";

const PROVIDER_ORIGIN = "https://api.github.com";
const LOGIN_ORIGIN = "https://github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "Teyrin-Desktop/11A";
const MAX_JSON_BYTES = 8 * 1024 * 1024;

/** A review waits for this many rate-limit retries before giving up. */
const MAX_RATE_LIMIT_RETRIES = 3;
/** Bounded so a repeatedly failing grant cannot mint identities forever. */
const MAX_GRANT_GENERATIONS = 50;
/** Capped so one retry cannot stall a review for longer than this. */
const MAX_RETRY_WAIT_MS = 20_000;
const DEFAULT_RETRY_WAIT_MS = 5_000;

/** Renew this far ahead of expiry, so a request in flight cannot age out. */
const TOKEN_RENEWAL_MARGIN_MS = 5 * 60 * 1_000;
const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_TREE_ENTRIES = 10_000;
const MAX_TREE_REQUESTS = 2_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_CONTENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const STALE_AFTER_MS = 60 * 60 * 1_000;

/** Bounds the archive download itself, before any decompression is attempted. */
const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024;
/**
 * Bounds decompression, independent of the content budget below: a repository
 * can legitimately contain far more vendored/binary/oversized bytes than this
 * connector will ever keep as evidence content, and those still have to be
 * decompressed to be walked and classified.
 */
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;

const githubManifestSeed = {
  allowedMethods: [
    "github.checks.read",
    "github.pull_request.snapshot",
    "github.repository.snapshot",
  ],
  contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
  dataClasses: [
    "repository_content",
    "issue_metadata",
    "verification_metadata",
  ],
  deniedCapabilities: [
    "arbitrary.command",
    "github.branch.write",
    "github.comment.write",
    "github.merge",
    "github.push",
    "github.workflow.dispatch",
    "secret.read",
  ],
  id: "manifest_github_read_v1",
  limits: {
    maxItemsPerRequest: MAX_TREE_ENTRIES,
    maxResponseBytes: MAX_JSON_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  provider: "github",
  resourceKinds: ["github_repository"],
  reviewedAt: "2026-08-14T00:00:00.000Z",
} as const;

export const GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1: ConnectionCapabilityManifestV1 =
  deepFreeze({
    ...githubManifestSeed,
    manifestHash: developerCapabilityManifestHashV1(githubManifestSeed),
  });

export type GitHubFetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface GitHubSecretBroker {
  /**
   * Account-owned credential for sign-in, reauthorisation and installation
   * discovery only. It is deliberately a different capability from content
   * issuance, so discovering a repository cannot become authority to read it.
   *
   * Optional only as a migration seam for the encrypted credential vault,
   * which is also used directly as a storage primitive. A composed connector
   * broker must implement it; discovery fails closed when it is absent.
   */
  issueGitHubDiscoveryAccessToken?(input: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }): Promise<{
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }>;
  /** Exact-workspace content credential; never used for account discovery. */
  issueGitHubAccessToken(input: {
    readonly connectionId: string;
    readonly scope: CanonicalScopeV2;
  }): Promise<{
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind?: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }>;
  revokeGitHubCredential(connectionId: string): Promise<void>;
  storeGitHubCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly clientId?: string;
    readonly credentialKind: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }): Promise<void>;
}

export interface GitHubDeviceFlowV1 {
  readonly expiresAt: string;
  readonly flowId: string;
  readonly intervalSeconds: number;
  readonly userCode: string;
  readonly verificationUri: string;
}

export interface GitHubRepositoryDescriptorV1 {
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly isPrivate: boolean;
  readonly name: string;
  readonly ownerLogin: string;
  readonly providerRepositoryId: string;
  readonly webUrl: string;
}

export interface GitHubConnectionResultV1 {
  readonly profile: ConnectionProfileV1;
  readonly providerPermissions: readonly string[];
}

export type GitHubDevicePollResultV1 =
  | {
      readonly retryAfterSeconds: number;
      readonly status: "pending";
    }
  | {
      readonly connection: GitHubConnectionResultV1;
      readonly status: "connected";
    };

interface DeviceSession {
  readonly clientId: string;
  readonly deviceCode: string;
  readonly expiresAt: string;
  intervalSeconds: number;
  nextPollAt: number;
}

interface ProviderResponse<T> {
  readonly etag?: string;
  readonly oauthScopes?: readonly string[];
  readonly rateLimit: GitHubRateLimitV1;
  readonly requestId?: string;
  readonly value: T;
}

export interface GitHubRateLimitV1 {
  readonly limit?: number;
  readonly remaining?: number;
  readonly resetAt?: string;
  readonly resource?: string;
}

interface GitHubTreeEntry {
  readonly mode: string;
  readonly path: string;
  readonly sha: string;
  readonly size?: number;
  readonly type: "blob" | "commit" | "tree";
}

interface GitHubSnapshotRecord {
  readonly kind: DeveloperEvidenceKindV1;
  readonly mimeType: string;
  readonly objectId: string;
  readonly payload: unknown;
  readonly providerModifiedAt?: string;
  readonly providerVersion: string;
  readonly redactions?: EvidenceEnvelopeV1["redactions"];
  readonly truncation: EvidenceTruncationV1;
}

interface FrozenGitHubMaterial {
  readonly commitSha: string;
  readonly complete: boolean;
  readonly cursorSeed: string;
  /** Provider-owned privacy is a minimum classification, never a user label. */
  readonly isPrivate: boolean;
  readonly records: readonly GitHubSnapshotRecord[];
}

interface GitHubFreezeOptions {
  readonly includeChecks?: boolean;
  readonly pullRequestNumber?: number;
  readonly ref?: string;
  readonly signal?: AbortSignal;
}

export class GitHubConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "consent_required"
      | "invalid_provider_response"
      | "rate_limited"
      | "scope_mismatch"
      | "token_expired",
    readonly retryAt?: string,
  ) {
    super(message);
    this.name = "GitHubConnectorError";
  }
}

export class GitHubConnector {
  readonly #deviceSessions = new Map<string, DeviceSession>();
  /** owner/name path per repository id, resolved from the installation. */
  readonly #repositoryPaths = new Map<string, string>();
  readonly #etagCache = new Map<
    string,
    { readonly etag: string; readonly value: unknown }
  >();
  readonly #fetch: GitHubFetchImplementation;
  readonly #octokitFetch: GitHubFetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #renewals = new Map<string, Promise<string | undefined>>();
  readonly #revokedConnections = new Set<string>();
  readonly #verifiedPrincipals = new Map<
    string,
    {
      readonly accessTokenHash: string;
      readonly providerPrincipalId: string;
    }
  >();
  /** Canonical account identity shared by this principal's workspaces. */
  readonly #accountScope: CanonicalScopeV2;
  /** Exact workspace authority required before repository content is read. */
  readonly #workspaceScope: CanonicalScopeV2;
  readonly #secretBroker: GitHubSecretBroker;

  constructor(options: {
    readonly fetchImplementation?: GitHubFetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
    readonly scope: CanonicalScopeV2;
    readonly secretBroker: GitHubSecretBroker;
  }) {
    assertCanonicalScopeV2(options.scope, "GitHub connector scope");
    this.#workspaceScope = { ...options.scope };
    this.#accountScope = {
      ...options.scope,
      workspaceId: DEVELOPER_ACCOUNT_CONNECTION_WORKSPACE_ID_V1,
    };
    this.#secretBroker = options.secretBroker;
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    // Octokit's own calls never inspect a Location header themselves, and
    // exactly one of them - the archive download - is a real GitHub redirect
    // to codeload.github.com. Manual mode (needed by the raw JSON path below,
    // which never expects a redirect and must not silently resend its bearer
    // token to a URL GitHub happened to point it at) turns that redirect into
    // a "successful" response with an empty body instead of the tarball.
    // Letting it follow normally is safe here specifically: a spec-compliant
    // fetch strips the Authorization header on any cross-origin redirect, and
    // api.github.com -> codeload.github.com is cross-origin.
    this.#octokitFetch =
      options.fetchImplementation ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = validTimeout(
      options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }

  /**
   * A transport for one call's token.
   *
   * Pagination, retry and GitHub's rate limiters are Octokit's job now, for
   * the two endpoints below where a fan-out over many pages or many files is
   * exactly the pattern that used to trip a secondary rate limit. Everything
   * else in this class still talks to GitHub directly: those calls need
   * response headers (an ETag to cache against, the OAuth scopes header, the
   * full rate-limit envelope) or the full raw JSON body that this narrow
   * transport deliberately does not expose.
   */
  #transportFor(token: string): GitHubTransportV2 {
    return new GitHubTransportV2({
      accessToken: token,
      fetch: (input, init) => this.#octokitFetch(String(input), init ?? {}),
      maxResponseBytes: MAX_ARCHIVE_COMPRESSED_BYTES,
      requestTimeoutMs: this.#requestTimeoutMs,
      userAgent: USER_AGENT,
    });
  }

  /** Exact constructor-owned scope used for every workspace resource grant. */
  workspaceScope(): CanonicalScopeV2 {
    return { ...this.#workspaceScope };
  }

  async beginDeviceFlow(clientId: string): Promise<GitHubDeviceFlowV1> {
    const publicClientId = boundedClientId(clientId);
    const response = await this.#publicRequest(
      `${LOGIN_ORIGIN}/login/device/code`,
      {
        body: new URLSearchParams({ client_id: publicClientId }).toString(),
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      },
      MAX_TOKEN_BYTES,
    );
    const value = response.value;
    if (
      !isRecord(value) ||
      typeof value.device_code !== "string" ||
      typeof value.user_code !== "string" ||
      typeof value.verification_uri !== "string" ||
      typeof value.expires_in !== "number" ||
      typeof value.interval !== "number"
    ) {
      throw invalidResponse("GitHub device authorisation response is invalid.");
    }
    const verification = exactLoginUrl(value.verification_uri);
    const intervalSeconds = boundedInteger(value.interval, 1, 60);
    const expiresAt = new Date(
      this.#now().getTime() +
        boundedInteger(value.expires_in, 60, 1_800) * 1_000,
    ).toISOString();
    const flowId = `github_flow_${randomUUID()}`;
    this.#deviceSessions.set(flowId, {
      clientId: publicClientId,
      deviceCode: boundedOpaque(value.device_code, 1_024, "device code"),
      expiresAt,
      intervalSeconds,
      nextPollAt: this.#now().getTime(),
    });
    return {
      expiresAt,
      flowId,
      intervalSeconds,
      userCode: boundedOpaque(value.user_code, 64, "user code"),
      verificationUri: verification,
    };
  }

  async pollDeviceFlow(flowId: string): Promise<GitHubDevicePollResultV1> {
    assertIdentifier(flowId, "GitHub device flow id");
    const session = this.#deviceSessions.get(flowId);
    const now = this.#now().getTime();
    if (!session || Date.parse(session.expiresAt) <= now) {
      this.#deviceSessions.delete(flowId);
      throw new GitHubConnectorError(
        "GitHub device authorisation expired.",
        "token_expired",
      );
    }
    if (now < session.nextPollAt) {
      return {
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((session.nextPollAt - now) / 1_000),
        ),
        status: "pending",
      };
    }
    session.nextPollAt = now + session.intervalSeconds * 1_000;
    const response = await this.#publicRequest(
      `${LOGIN_ORIGIN}/login/oauth/access_token`,
      {
        body: new URLSearchParams({
          client_id: session.clientId,
          device_code: session.deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      },
      MAX_TOKEN_BYTES,
    );
    if (!isRecord(response.value))
      throw invalidResponse("GitHub token response is invalid.");
    const error = optionalString(response.value.error);
    if (error === "authorization_pending") {
      return { retryAfterSeconds: session.intervalSeconds, status: "pending" };
    }
    if (error === "slow_down") {
      session.intervalSeconds = Math.min(60, session.intervalSeconds + 5);
      return { retryAfterSeconds: session.intervalSeconds, status: "pending" };
    }
    if (error === "access_denied") {
      this.#deviceSessions.delete(flowId);
      throw new GitHubConnectorError(
        "GitHub authorisation was denied.",
        "access_denied",
      );
    }
    if (error === "expired_token") {
      this.#deviceSessions.delete(flowId);
      throw new GitHubConnectorError(
        "GitHub device authorisation expired.",
        "token_expired",
      );
    }
    const token = requiredToken(response.value.access_token);
    const permissions = splitScopeHeader(optionalString(response.value.scope));
    this.#deviceSessions.delete(flowId);
    // A GitHub App user token expires in eight hours and comes with the means
    // to renew itself. Discarding that made every connection die overnight.
    const refreshToken = optionalString(response.value.refresh_token);
    const expiresIn = Number(response.value.expires_in);
    return {
      connection: await this.#createConnection(
        token,
        "oauth_device",
        "device_access_token",
        permissions,
        {
          clientId: session.clientId,
          ...(Number.isFinite(expiresIn) && expiresIn > 0
            ? {
                expiresAt: new Date(
                  this.#now().getTime() + expiresIn * 1_000,
                ).toISOString(),
              }
            : {}),
          ...(refreshToken ? { refreshToken } : {}),
        },
      ),
      status: "connected",
    };
  }

  /**
   * Promote a freshly authorised device-flow credential into an established
   * connection without changing the connection identity that existing grants,
   * evidence and audit records refer to.
   *
   * Device credentials are short-lived and GitHub can legitimately issue a
   * token that reflects a newer installation selection than the one currently
   * stored locally. Re-registering that token as a new connection would leave
   * the old resource grants stranded. The replacement is therefore accepted
   * only for the same scoped GitHub identity, stored before the temporary
   * credential is removed, and returns the original connection id.
   */
  async adoptReauthorisedDeviceConnection(
    existing: ConnectionProfileV1,
    replacement: GitHubConnectionResultV1,
  ): Promise<GitHubConnectionResultV1> {
    this.#assertReauthorisationConnection(existing);
    this.#assertDiscoveryConnection(replacement.profile);
    if (replacement.profile.authType !== "oauth_device") {
      throw new GitHubConnectorError(
        "GitHub reauthorisation must use the browser device flow.",
        "access_denied",
      );
    }
    const existingPrincipalId = existing.providerPrincipalId;
    const replacementPrincipalId = replacement.profile.providerPrincipalId;
    if (
      existingPrincipalId === undefined ||
      replacementPrincipalId === undefined ||
      existingPrincipalId !== replacementPrincipalId
    ) {
      // The device flow has already persisted its credential under a temporary
      // connection ID by the time identity can be compared. A different
      // account must never be promoted, and retaining that otherwise
      // unreachable access/refresh pair would leave an unnecessary reusable
      // credential behind. Mark it unusable in this connector before asking
      // custody to remove it; if secure-storage cleanup itself fails, the
      // original stable denial still fails closed without exposing local
      // diagnostics. Never touch the established connection if an invalid
      // caller aliases the two identities to the same ID.
      if (replacement.profile.id !== existing.id) {
        this.#revokedConnections.add(replacement.profile.id);
        this.#verifiedPrincipals.delete(replacement.profile.id);
        await this.#secretBroker
          .revokeGitHubCredential(replacement.profile.id)
          .catch(() => undefined);
      }
      throw new GitHubConnectorError(
        "GitHub reauthorisation returned a different account.",
        "access_denied",
      );
    }

    const credential = await this.#issueCredential(
      replacement.profile.id,
      "discovery",
    );
    if (credential.credentialKind !== "device_access_token") {
      throw new GitHubConnectorError(
        "GitHub reauthorisation did not return a renewable device credential.",
        "invalid_provider_response",
      );
    }

    await this.#secretBroker.storeGitHubCredential({
      accessToken: credential.accessToken,
      ...(credential.clientId ? { clientId: credential.clientId } : {}),
      connectionId: existing.id,
      credentialKind: "device_access_token",
      ...(credential.expiresAt ? { expiresAt: credential.expiresAt } : {}),
      ...(credential.refreshToken
        ? { refreshToken: credential.refreshToken }
        : {}),
    });
    await this.#secretBroker.revokeGitHubCredential(replacement.profile.id);
    this.#verifiedPrincipals.set(existing.id, {
      accessTokenHash: sha256(credential.accessToken),
      providerPrincipalId: replacementPrincipalId,
    });
    this.#verifiedPrincipals.delete(replacement.profile.id);

    return {
      profile: {
        ...existing,
        authType: "oauth_device",
        checkedAt: this.#now().toISOString(),
        displayIdentity: replacement.profile.displayIdentity,
        providerPrincipalId: replacementPrincipalId,
        status: "connected",
      },
      providerPermissions: replacement.providerPermissions,
    };
  }

  async connectPersonalToken(
    accessToken: string,
  ): Promise<GitHubConnectionResultV1> {
    return this.#createConnection(
      requiredToken(accessToken),
      "personal_token",
      "fine_grained_pat",
      [],
    );
  }

  /**
   * Uses a browser sign-in the owner made on another of their computers.
   *
   * Teyrin Cloud holds the only copy that can renew it, so none is kept here
   * and no expiry is recorded: the caller asks for fresh access as needed.
   */
  async connectIssuedSession(
    accessToken: string,
  ): Promise<GitHubConnectionResultV1> {
    return this.#createConnection(
      requiredToken(accessToken),
      "oauth_device",
      "device_access_token",
      [],
    );
  }

  /**
   * Resolves a legacy profile to GitHub's immutable numeric account id.
   *
   * This method is intentionally main-process-only: it returns identity
   * metadata, never a credential, and is the explicit backfill seam callers
   * must use before normal discovery or read authority can proceed.
   */
  async verifyConnectionPrincipal(
    connection: ConnectionProfileV1,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly displayIdentity: string;
    readonly providerPrincipalId: string;
  }> {
    this.#assertDiscoveryConnection(connection);
    return this.#withTokenRetry(
      connection,
      "discovery",
      (accessToken) =>
        this.#observeTokenPrincipal(connection, accessToken, options.signal),
      false,
      options.signal,
    );
  }

  /**
   * Credential deletion is checked against connection identity only. A revoked
   * connection must remain revocable so an interrupted disconnect can always
   * be retried until the stored credential is gone.
   */
  async revoke(connection: ConnectionProfileV1): Promise<void> {
    this.#assertConnectionIdentity(connection);
    this.#revokedConnections.add(connection.id);
    this.#verifiedPrincipals.delete(connection.id);
    await this.#renewals.get(connection.id)?.catch(() => undefined);
    await this.#secretBroker.revokeGitHubCredential(connection.id);
  }

  /**
   * Runs one complete read generation with one token, then retries the whole
   * generation once when GitHub rejects that token.
   *
   * Keeping token selection outside the operation prevents a multi-request
   * snapshot from mixing credentials. A rejected attempt has no durable side
   * effect; the development repository commits only the returned generation.
   */
  async #withTokenRetry<T>(
    connection: ConnectionProfileV1,
    purpose: "content" | "discovery",
    operation: (accessToken: string) => Promise<T>,
    verifyPrincipal = true,
    signal?: AbortSignal,
  ): Promise<T> {
    const execute = async (accessToken: string): Promise<T> => {
      assertSignalActive(signal);
      if (verifyPrincipal) {
        await this.#ensureTokenPrincipal(connection, accessToken, signal);
      }
      return operation(accessToken);
    };
    assertSignalActive(signal);
    const accessToken = await this.#token(connection.id, purpose, signal);
    try {
      return await execute(accessToken);
    } catch (error) {
      if (
        !(error instanceof GitHubConnectorError) ||
        error.code !== "token_expired"
      ) {
        throw error;
      }
      assertSignalActive(signal);
      const renewed = await this.#renewRejectedToken(
        connection.id,
        accessToken,
        purpose,
        signal,
      );
      if (!renewed) throw error;
      return execute(renewed);
    }
  }

  /**
   * Live calls for the chat tools. They use the account credential, so they
   * reach what the GitHub App installation was given and nothing more; every
   * result is untrusted content. Writes are reached only after the desktop's
   * approval step.
   */
  async live<T>(
    connection: ConnectionProfileV1,
    operation: (transport: GitHubTransportV2) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.#assertDiscoveryConnection(connection);
    return this.#withTokenRetry(
      connection,
      "discovery",
      async (token) => {
        try {
          return await operation(this.#transportFor(token));
        } catch (error) {
          throw translateTransportError(error, this.#now());
        }
      },
      true,
      signal,
    );
  }

  /**
   * Hands the account credential to a main-process git push. The caller
   * passes it to git through its environment for one command and never
   * stores, logs or forwards it; the coding sandbox never sees it.
   */
  async withGitCredential<T>(
    connection: ConnectionProfileV1,
    operation: (accessToken: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.#assertDiscoveryConnection(connection);
    return this.#withTokenRetry(
      connection,
      "discovery",
      operation,
      true,
      signal,
    );
  }

  /**
   * The repositories this installation may read.
   *
   * Installation-scoped rather than user-scoped. `/user/repos` answers what the
   * signed-in person can see, which is not a permission boundary: it returns
   * repositories the app was never granted and, for a GitHub App without
   * repository scope, omits the private ones it was. Access is decided by the
   * installation, so the installation is what is read.
   */
  async listRepositories(
    connection: ConnectionProfileV1,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly GitHubRepositoryDescriptorV1[]> {
    this.#assertDiscoveryConnection(connection);
    return this.#withTokenRetry(
      connection,
      "discovery",
      (token) =>
        this.#listRepositoriesWithToken(token, undefined, options.signal),
      true,
      options.signal,
    );
  }

  async #listRepositoriesWithToken(
    token: string,
    installationIds?: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly GitHubRepositoryDescriptorV1[]> {
    const repositories: GitHubRepositoryDescriptorV1[] = [];
    const seen = new Set<string>();
    const transport = this.#transportFor(token);
    const ids =
      installationIds ?? (await this.#listInstallationIds(token, signal));
    try {
      for (const installationId of ids) {
        const listed = await transport.listInstallationRepositories(
          Number(installationId),
          { signal },
        );
        for (const item of listed) {
          const descriptor = toRepositoryDescriptor(item);
          // One repository can be reachable through more than one
          // installation; listing it twice would offer the same grant twice.
          if (seen.has(descriptor.providerRepositoryId)) continue;
          seen.add(descriptor.providerRepositoryId);
          repositories.push(descriptor);
        }
      }
    } catch (error) {
      throw translateTransportError(error, this.#now());
    }
    return repositories;
  }

  /**
   * How much access this connection actually has.
   *
   * Zero repositories has two very different causes: the app is not installed
   * at all, or it is installed and no repository was selected for it. They
   * need different actions from the person, so they are reported apart rather
   * than both surfacing as an empty list.
   */
  async describeAccess(
    connection: ConnectionProfileV1,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly installations: number;
    readonly repositories: number;
    readonly repositoriesPerInstallation: readonly {
      readonly installationId: string;
      readonly repositoryCount: number;
    }[];
  }> {
    this.#assertDiscoveryConnection(connection);
    return this.#withTokenRetry(
      connection,
      "discovery",
      async (token) => {
        const installationIds = await this.#listInstallationIds(
          token,
          options.signal,
        );
        const repositories = new Set<string>();
        const repositoriesPerInstallation: {
          installationId: string;
          repositoryCount: number;
        }[] = [];
        const transport = this.#transportFor(token);
        try {
          for (const installationId of installationIds) {
            assertSignalActive(options.signal);
            const listed = await transport.listInstallationRepositories(
              Number(installationId),
              { signal: options.signal },
            );
            repositoriesPerInstallation.push({
              installationId,
              repositoryCount: listed.length,
            });
            for (const item of listed) {
              repositories.add(
                toRepositoryDescriptor(item).providerRepositoryId,
              );
            }
          }
        } catch (error) {
          throw translateTransportError(error, this.#now());
        }
        return {
          installations: installationIds.length,
          repositories: repositories.size,
          repositoriesPerInstallation,
        };
      },
      true,
      options.signal,
    );
  }
  /**
   *
   * An empty result is a real answer, not a failure: it means the app has been
   * authorized but not installed, which is a state the interface must be able
   * to tell apart from having no credential at all.
   */
  async #listInstallationIds(
    token: string,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    assertSignalActive(signal);
    try {
      const ids = await this.#transportFor(token).listInstallationIds({
        signal,
      });
      return ids.map((id) => numericId(id, "installation"));
    } catch (error) {
      throw translateTransportError(error, this.#now());
    }
  }

  async inspectRepository(
    connection: ConnectionProfileV1,
    providerRepositoryId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly descriptor: GitHubRepositoryDescriptorV1;
    readonly permission: ConnectorPermissionSnapshotV1;
  }> {
    this.#assertDiscoveryConnection(connection);
    const repositoryId = numericProviderId(providerRepositoryId);
    return this.#withTokenRetry(
      connection,
      "discovery",
      async (token) => {
        const repositoryPath = await this.#repositoryPath(
          repositoryId,
          token,
          options.signal,
        );
        const response = await this.#apiRequest(
          repositoryPath,
          token,
          MAX_JSON_BYTES,
          undefined,
          options.signal,
        );
        const principalResponse = await this.#apiRequest(
          "/user",
          token,
          MAX_JSON_BYTES,
          undefined,
          options.signal,
        );
        const descriptor = repositoryDescriptor(response.value);
        if (descriptor.providerRepositoryId !== repositoryId) {
          throw invalidResponse(
            "GitHub repository response escaped the selected resource.",
          );
        }
        const repo = asRecord(response.value, "GitHub repository");
        const principal = asRecord(principalResponse.value, "GitHub user");
        const providerPrincipalId = requiredNumericId(principal, "id");
        if (
          connection.providerPrincipalId !== undefined &&
          providerPrincipalId !== connection.providerPrincipalId
        ) {
          throw new GitHubConnectorError(
            "GitHub credential returned a different account.",
            "access_denied",
          );
        }
        const providerPermissions = repositoryPermissions(repo, response);
        const permissionSeed = {
          checkedAt: this.#now().toISOString(),
          connectionId: connection.id,
          contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
          providerPermissions,
          providerPrincipalId,
          resourceGrantId: githubGrantId(connection.id, repositoryId),
          status: "active" as const,
        };
        return {
          descriptor,
          permission: {
            ...permissionSeed,
            hash: developerPermissionSnapshotHashV1(permissionSeed),
          },
        };
      },
      true,
      options.signal,
    );
  }

  async freeze(
    authority: DeveloperReadAuthorityV1,
    options: GitHubFreezeOptions = {},
  ): Promise<DeveloperEvidenceGenerationV1> {
    this.#assertAuthority(authority, "github.repository.snapshot");
    return this.#withTokenRetry(
      authority.connection,
      "content",
      (token) => this.#freezeWithToken(authority, options, token),
      true,
      options.signal,
    );
  }

  async #freezeWithToken(
    authority: DeveloperReadAuthorityV1,
    options: GitHubFreezeOptions,
    token: string,
  ): Promise<DeveloperEvidenceGenerationV1> {
    assertSignalActive(options.signal);
    const repositoryId = numericProviderId(authority.grant.providerResourceId);
    const repositoryPath = await this.#repositoryPath(repositoryId, token);
    const repositoryResponse = await this.#apiRequest(
      repositoryPath,
      token,
      MAX_JSON_BYTES,
      `${authority.connection.id}:repository:${repositoryId}`,
      options.signal,
    );
    const repository = asRecord(repositoryResponse.value, "GitHub repository");
    if (requiredNumericId(repository, "id") !== repositoryId) {
      throw invalidResponse(
        "GitHub repository response escaped the resource grant.",
      );
    }
    const ref = boundedRef(
      options.ref ??
        selectedRef(authority.grant) ??
        requiredString(repository, "default_branch"),
    );
    const commitResponse = await this.#apiRequest(
      `${repositoryPath}/commits/${encodeURIComponent(ref)}`,
      token,
      MAX_JSON_BYTES,
      undefined,
      options.signal,
    );
    const commit = asRecord(commitResponse.value, "GitHub commit");
    const commitSha = requiredSha(commit, "sha");
    const commitDetail = asRecord(commit.commit, "GitHub commit detail");
    const tree = asRecord(commitDetail.tree, "GitHub commit tree");
    const treeSha = requiredSha(tree, "sha");
    const walked = await this.#walkTree(
      repositoryPath,
      treeSha,
      token,
      options.signal,
    );
    const fullName = requiredString(repository, "full_name");
    const archive = await this.#archiveContent(
      token,
      repositoryOwner(fullName),
      repositoryName(fullName),
      commitSha,
      options.signal,
    );
    const records: GitHubSnapshotRecord[] = [
      record("repository", `repository:${repositoryId}`, commitSha, {
        defaultBranch: requiredString(repository, "default_branch"),
        fullName: requiredString(repository, "full_name"),
        id: repositoryId,
        private: repository.private === true,
        webUrl: exactGitHubWebUrl(requiredString(repository, "html_url")),
      }),
      record("commit", `commit:${commitSha}`, commitSha, {
        authorDate: optionalNestedString(commitDetail, "author", "date"),
        committerDate: optionalNestedString(commitDetail, "committer", "date"),
        message: boundedText(
          requiredString(commitDetail, "message"),
          64 * 1024,
          "commit message",
        ),
        parents: boundedShaList(commit.parents),
        sha: commitSha,
        treeSha,
      }),
    ];
    let totalContentBytes = 0;
    let complete = walked.complete && archive.complete;
    for (const entry of walked.entries) {
      if (entry.type === "tree") continue;
      const boundary = fileBoundary(entry);
      let content: string | undefined;
      let truncation = boundary.truncation;
      if (!boundary.metadataOnly) {
        if (totalContentBytes >= MAX_TOTAL_CONTENT_BYTES) {
          // The workspace content budget is already spent. Record the omission
          // explicitly rather than emitting a file that looks complete.
          complete = false;
          truncation = {
            ...(entry.size !== undefined ? { originalBytes: entry.size } : {}),
            reason: "budget",
            truncated: true,
          };
        } else {
          const bytes = archive.byPath.get(entry.path);
          if (!bytes) {
            // Present in the tree but absent from the archive of the same
            // commit. The archive's own bounded limits already explain why -
            // it is read below - so this is an omission to record, not a
            // silently empty file.
            complete = false;
            truncation = {
              ...(entry.size !== undefined
                ? { originalBytes: entry.size }
                : {}),
              reason: archiveOmissionTruncationReason(
                archive.omissions.get(entry.path),
              ),
              truncated: true,
            };
          } else if (
            gitBlobSha(bytes) !== entry.sha ||
            (entry.size !== undefined && bytes.byteLength !== entry.size)
          ) {
            throw invalidResponse(
              "GitHub archive content does not match the repository tree.",
            );
          } else if (bytes.includes(0)) {
            truncation = {
              originalBytes: bytes.byteLength,
              reason: "binary_metadata_only",
              truncated: true,
            };
          } else if (
            totalContentBytes + bytes.byteLength <=
            MAX_TOTAL_CONTENT_BYTES
          ) {
            content = bytes.toString("utf8");
            totalContentBytes += bytes.byteLength;
          } else {
            complete = false;
            truncation = {
              originalBytes: bytes.byteLength,
              reason: "budget",
              truncated: true,
            };
          }
        }
      }
      records.push(
        record(
          "file",
          `file:${entry.path}`,
          entry.sha,
          {
            ...(content !== undefined ? { content } : {}),
            mode: entry.mode,
            path: entry.path,
            sha: entry.sha,
            size: entry.size ?? null,
            type: entry.type,
          },
          truncation,
        ),
      );
    }
    assertSignalActive(options.signal);
    if (options.pullRequestNumber !== undefined) {
      this.#assertAuthority(authority, "github.pull_request.snapshot");
      records.push(
        await this.#pullRequestRecord(
          repositoryPath,
          boundedInteger(options.pullRequestNumber, 1, 2_147_483_647),
          token,
          options.signal,
        ),
      );
    }
    if (options.includeChecks) {
      this.#assertAuthority(authority, "github.checks.read");
      records.push(
        await this.#checksRecord(
          repositoryPath,
          commitSha,
          token,
          options.signal,
        ),
      );
    }
    const cursorSeed = stableJson({
      commitSha,
      etag: repositoryResponse.etag ?? "",
      requestId: repositoryResponse.requestId ?? "",
      treeSha,
    });
    return buildGeneration(
      authority,
      {
        commitSha,
        complete,
        cursorSeed,
        isPrivate: repository.private === true,
        records,
      },
      this.#now(),
    );
  }

  async #createConnection(
    accessToken: string,
    authType: "oauth_device" | "personal_token",
    credentialKind: "device_access_token" | "fine_grained_pat",
    tokenPermissions: readonly string[],
    renewal?: {
      readonly clientId?: string;
      readonly expiresAt?: string;
      readonly refreshToken?: string;
    },
  ): Promise<GitHubConnectionResultV1> {
    const user = await this.#apiRequest("/user", accessToken);
    const profile = asRecord(user.value, "GitHub user");
    const login = boundedText(
      requiredString(profile, "login"),
      240,
      "GitHub login",
    );
    const providerPrincipalId = requiredNumericId(profile, "id");
    const providerPermissions = unique([
      ...tokenPermissions,
      ...(user.oauthScopes ?? []),
    ]).sort();
    const connectionId = `conn_gh_${randomUUID()}`;
    await this.#secretBroker.storeGitHubCredential({
      accessToken,
      ...(renewal?.clientId ? { clientId: renewal.clientId } : {}),
      connectionId,
      credentialKind,
      ...(renewal?.expiresAt ? { expiresAt: renewal.expiresAt } : {}),
      ...(renewal?.refreshToken ? { refreshToken: renewal.refreshToken } : {}),
    });
    const now = this.#now().toISOString();
    const connection: ConnectionProfileV1 = {
      authType,
      capabilityManifestHash:
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash,
      capabilityManifestId: GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.id,
      checkedAt: now,
      connectedAt: now,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      createdAt: now,
      displayIdentity: login,
      id: connectionId,
      provider: "github",
      providerPrincipalId,
      scope: this.#accountScope,
      status: "connected",
    };
    assertConnectionProfileV1(connection);
    this.#verifiedPrincipals.set(connectionId, {
      accessTokenHash: sha256(accessToken),
      providerPrincipalId,
    });
    return { profile: connection, providerPermissions };
  }

  async #walkTree(
    repositoryPath: string,
    rootTreeSha: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly complete: boolean;
    readonly entries: readonly GitHubTreeEntry[];
  }> {
    assertSignalActive(signal);
    const recursive = await this.#apiRequest(
      `${repositoryPath}/git/trees/${rootTreeSha}?recursive=1`,
      token,
      MAX_JSON_BYTES,
      undefined,
      signal,
    );
    const recursiveValue = asRecord(recursive.value, "GitHub tree");
    if (recursiveValue.truncated !== true) {
      return { complete: true, entries: treeEntries(recursiveValue.tree, "") };
    }
    const entries: GitHubTreeEntry[] = [];
    const queue: { prefix: string; sha: string }[] = [
      { prefix: "", sha: rootTreeSha },
    ];
    let requests = 0;
    while (queue.length > 0) {
      if (
        ++requests > MAX_TREE_REQUESTS ||
        entries.length >= MAX_TREE_ENTRIES
      ) {
        return { complete: false, entries: entries.slice(0, MAX_TREE_ENTRIES) };
      }
      const next = queue.shift()!;
      assertSignalActive(signal);
      const response = await this.#apiRequest(
        `${repositoryPath}/git/trees/${next.sha}`,
        token,
        MAX_JSON_BYTES,
        undefined,
        signal,
      );
      const value = asRecord(response.value, "GitHub subtree");
      if (value.truncated === true) {
        throw invalidResponse(
          "GitHub returned a truncated non-recursive subtree.",
        );
      }
      for (const entry of treeEntries(value.tree, next.prefix)) {
        if (entries.length >= MAX_TREE_ENTRIES) {
          return { complete: false, entries };
        }
        entries.push(entry);
        if (entry.type === "tree")
          queue.push({ prefix: entry.path, sha: entry.sha });
      }
    }
    return { complete: true, entries };
  }

  /**
   * Downloads and extracts the tarball of one exact commit.
   *
   * One bounded request replaces what used to be one API call per file - the
   * fan-out that GitHub's secondary rate limit exists to slow down. The tree
   * walk above still supplies the authoritative manifest (mode, git blob sha,
   * type, so submodules and symlinks are still recorded as metadata-only
   * exactly as before); this only supplies file bytes, keyed by path, for
   * whichever of those entries the manifest says need content.
   */
  async #archiveContent(
    token: string,
    owner: string,
    repo: string,
    commitSha: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly byPath: ReadonlyMap<string, Buffer>;
    readonly complete: boolean;
    readonly omissions: ReadonlyMap<string, string>;
  }> {
    let compressed: Buffer;
    try {
      compressed = await this.#transportFor(token).downloadArchive(
        owner,
        repo,
        commitSha,
        { signal },
      );
    } catch (error) {
      throw translateTransportError(error, this.#now());
    }
    if (compressed.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
      throw invalidResponse(
        "GitHub archive exceeds the permitted download size.",
      );
    }
    const extraction = extractTarGz(compressed, {
      maxEntries: MAX_TREE_ENTRIES,
      maxEntryBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_CONTENT_BYTES,
      maxUncompressedBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
    });
    return {
      byPath: new Map(
        extraction.entries.map((entry) => [entry.path, entry.bytes]),
      ),
      complete: !extraction.truncated,
      omissions: new Map(
        extraction.omissions.map((omission) => [
          omission.path,
          omission.reason,
        ]),
      ),
    };
  }

  async #pullRequestRecord(
    repositoryPath: string,
    number: number,
    token: string,
    signal?: AbortSignal,
  ): Promise<GitHubSnapshotRecord> {
    const [pull, files, reviews, reviewComments, issueComments] =
      await Promise.all([
        this.#apiRequest(
          `${repositoryPath}/pulls/${number}`,
          token,
          MAX_JSON_BYTES,
          undefined,
          signal,
        ),
        this.#apiRequest(
          `${repositoryPath}/pulls/${number}/files?per_page=100`,
          token,
        ),
        this.#apiRequest(
          `${repositoryPath}/pulls/${number}/reviews?per_page=100`,
          token,
        ),
        this.#apiRequest(
          `${repositoryPath}/pulls/${number}/comments?per_page=100`,
          token,
        ),
        this.#apiRequest(
          `${repositoryPath}/issues/${number}/comments?per_page=100`,
          token,
        ),
      ]);
    const value = asRecord(pull.value, "GitHub pull request");
    const head = asRecord(value.head, "GitHub pull request head");
    const base = asRecord(value.base, "GitHub pull request base");
    const arrays = [
      boundedRecordArray(files.value, 100, "GitHub pull request files"),
      boundedRecordArray(reviews.value, 100, "GitHub pull request reviews"),
      boundedRecordArray(
        reviewComments.value,
        100,
        "GitHub pull request review comments",
      ),
      boundedRecordArray(
        issueComments.value,
        100,
        "GitHub pull request issue comments",
      ),
    ];
    const truncated = arrays.some((item) => item.length === 100);
    return record(
      "pull_request",
      `pull:${number}`,
      requiredSha(head, "sha"),
      {
        baseSha: requiredSha(base, "sha"),
        body: optionalBoundedText(value.body, 128 * 1024),
        comments: arrays[3]!.map(normaliseGitHubComment),
        files: arrays[0]!.map(normaliseGitHubPullFile),
        headSha: requiredSha(head, "sha"),
        number,
        reviewComments: arrays[2]!.map(normaliseGitHubComment),
        reviews: arrays[1]!.map(normaliseGitHubReview),
        state: requiredString(value, "state"),
        title: boundedText(
          requiredString(value, "title"),
          1_024,
          "pull request title",
        ),
        webUrl: exactGitHubWebUrl(requiredString(value, "html_url")),
      },
      truncated
        ? { reason: "provider_limit", truncated: true }
        : { truncated: false },
    );
  }

  async #checksRecord(
    repositoryPath: string,
    commitSha: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<GitHubSnapshotRecord> {
    const [checks, workflows] = await Promise.all([
      this.#apiRequest(
        `${repositoryPath}/commits/${commitSha}/check-runs?per_page=100`,
        token,
        MAX_JSON_BYTES,
        undefined,
        signal,
      ),
      // Workflow runs need the Actions permission, which this app does not ask
      // for: reading someone's CI history is not required to review their code.
      // A refusal here omits the workflow half and records that it was omitted,
      // rather than failing a snapshot whose check runs were readable.
      this.#apiRequest(
        `${repositoryPath}/actions/runs?head_sha=${commitSha}&per_page=100`,
        token,
      ).catch((error: unknown) => {
        if (
          error instanceof GitHubConnectorError &&
          error.code === "access_denied"
        ) {
          return undefined;
        }
        throw error;
      }),
    ]);
    const checkValue = asRecord(checks.value, "GitHub checks");
    const workflowValue = workflows
      ? asRecord(workflows.value, "GitHub workflow runs")
      : undefined;
    const checkRuns = boundedRecordArray(
      checkValue.check_runs,
      100,
      "GitHub check runs",
    );
    const workflowRuns = workflowValue
      ? boundedRecordArray(
          workflowValue.workflow_runs,
          100,
          "GitHub workflow runs",
        )
      : [];
    const truncated =
      optionalNumber(checkValue.total_count) > checkRuns.length ||
      (workflowValue !== undefined &&
        optionalNumber(workflowValue.total_count) > workflowRuns.length);
    return record(
      "check",
      `checks:${commitSha}`,
      commitSha,
      {
        checkRuns: checkRuns.map(normaliseGitHubCheckRun),
        commitSha,
        workflowRuns: workflowRuns.map(normaliseGitHubWorkflowRun),
      },
      // A workflow half this app may not read is an omission, not a provider
      // limit, but the contract has no reason for "not permitted" and
      // inventing one here would be a contract change made in passing. It is
      // recorded as truncated so the snapshot never claims to be complete.
      workflowValue === undefined || truncated
        ? { reason: "provider_limit", truncated: true }
        : { truncated: false },
    );
  }

  /**
   * The access token to use now, renewed if it has expired.
   *
   * A GitHub App user token lasts eight hours. Renewal happens here rather than
   * at each call site so that no caller has to know a token can age, and a
   * connection that has simply been idle overnight repairs itself instead of
   * asking a person to sign in again.
   */
  async #token(
    connectionId: string,
    purpose: "content" | "discovery",
    signal?: AbortSignal,
  ): Promise<string> {
    assertSignalActive(signal);
    this.#assertNotRevoked(connectionId);
    let credential;
    try {
      credential = await this.#issueCredential(connectionId, purpose);
    } catch {
      throw new GitHubConnectorError(
        "GitHub connection requires reauthorisation.",
        "token_expired",
      );
    }

    const expiresAt = credential.expiresAt
      ? Date.parse(credential.expiresAt)
      : undefined;
    // A missing or unparseable expiry is treated as due for renewal rather
    // than as "never expires": the credential holds a refresh token precisely
    // because the access token does expire, and reading silence as safety is
    // how a token quietly outlives what it was ever issued for.
    const stale =
      expiresAt === undefined ||
      !Number.isFinite(expiresAt) ||
      expiresAt - this.#now().getTime() <= TOKEN_RENEWAL_MARGIN_MS;
    if (!stale || !credential.refreshToken || !credential.clientId) {
      this.#assertNotRevoked(connectionId);
      return requiredToken(credential.accessToken);
    }

    const renewed = await this.#renewSingleFlight(
      connectionId,
      credential.refreshToken,
      credential.clientId,
      signal,
    );
    assertSignalActive(signal);
    this.#assertNotRevoked(connectionId);
    return renewed ?? requiredToken(credential.accessToken);
  }

  /**
   * A rejected token may already have been replaced by another request. Reuse
   * that replacement before attempting another refresh-token exchange.
   */
  async #renewRejectedToken(
    connectionId: string,
    rejectedToken: string,
    purpose: "content" | "discovery",
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    assertSignalActive(signal);
    if (this.#revokedConnections.has(connectionId)) return undefined;
    const credential = await this.#issueCredential(connectionId, purpose).catch(
      () => undefined,
    );
    if (!credential) return undefined;
    assertSignalActive(signal);
    if (this.#revokedConnections.has(connectionId)) return undefined;
    const currentToken = requiredToken(credential.accessToken);
    if (currentToken !== rejectedToken) return currentToken;
    if (!credential.refreshToken || !credential.clientId) return undefined;
    return this.#renewSingleFlight(
      connectionId,
      credential.refreshToken,
      credential.clientId,
      signal,
    );
  }

  /**
   * Selects one of two deliberately non-interchangeable issuance paths.
   *
   * Account discovery may enumerate resources before a workspace grant exists.
   * Content issuance carries the exact workspace scope and is reached only
   * after `#assertAuthority` has validated its active grant and permission.
   */
  async #issueCredential(
    connectionId: string,
    purpose: "content" | "discovery",
  ): ReturnType<GitHubSecretBroker["issueGitHubAccessToken"]> {
    if (purpose === "content") {
      return this.#secretBroker.issueGitHubAccessToken({
        connectionId,
        scope: this.#workspaceScope,
      });
    }
    const issue = this.#secretBroker.issueGitHubDiscoveryAccessToken;
    if (!issue) {
      throw new GitHubConnectorError(
        "GitHub account discovery credential issuance is unavailable.",
        "configuration",
      );
    }
    return issue.call(this.#secretBroker, {
      connectionId,
      scope: this.#accountScope,
    });
  }

  /** Serialises rotating refresh-token exchange per canonical connection. */
  async #renewSingleFlight(
    connectionId: string,
    refreshToken: string,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    assertSignalActive(signal);
    if (this.#revokedConnections.has(connectionId)) return undefined;
    const inFlight = this.#renewals.get(connectionId);
    if (inFlight) {
      const result = await inFlight;
      assertSignalActive(signal);
      return result;
    }
    const renewal = this.#renew(
      connectionId,
      refreshToken,
      clientId,
      signal,
    ).finally(() => {
      if (this.#renewals.get(connectionId) === renewal) {
        this.#renewals.delete(connectionId);
      }
    });
    this.#renewals.set(connectionId, renewal);
    return renewal;
  }

  /**
   * Exchanges a refresh token for a new access token.
   *
   * A failure returns undefined rather than throwing: the existing token may
   * still have minutes left on it, and losing the connection because renewal
   * was attempted slightly early would be worse than trying the old one.
   */
  async #renew(
    connectionId: string,
    refreshToken: string,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    assertSignalActive(signal);
    try {
      const response = await this.#publicRequest(
        `${LOGIN_ORIGIN}/login/oauth/access_token`,
        {
          body: new URLSearchParams({
            client_id: clientId,
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          }).toString(),
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
            "user-agent": USER_AGENT,
          },
          method: "POST",
        },
        MAX_JSON_BYTES,
        signal,
      );
      const body = asRecord(response.value, "GitHub token refresh");
      const accessToken = requiredToken(body["access_token"]);
      const nextRefresh = optionalString(body["refresh_token"]);
      const expiresIn = Number(body["expires_in"]);
      if (this.#revokedConnections.has(connectionId)) return undefined;
      await this.#secretBroker.storeGitHubCredential({
        accessToken,
        clientId,
        connectionId,
        credentialKind: "device_access_token",
        ...(Number.isFinite(expiresIn) && expiresIn > 0
          ? {
              expiresAt: new Date(
                this.#now().getTime() + expiresIn * 1_000,
              ).toISOString(),
            }
          : {}),
        ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
      });
      const verified = this.#verifiedPrincipals.get(connectionId);
      if (verified) {
        this.#verifiedPrincipals.set(connectionId, {
          accessTokenHash: sha256(accessToken),
          providerPrincipalId: verified.providerPrincipalId,
        });
      }
      return accessToken;
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
  }

  #assertNotRevoked(connectionId: string): void {
    if (this.#revokedConnections.has(connectionId)) {
      throw new GitHubConnectorError(
        "GitHub connection requires reauthorisation.",
        "token_expired",
      );
    }
  }

  /** Provider, scope and compiled-manifest binding, independent of status. */
  #assertConnectionIdentity(connection: ConnectionProfileV1): void {
    assertConnectionProfileV1(connection);
    if (
      connection.provider !== "github" ||
      !sameScope(connection.scope, this.#accountScope) ||
      connection.capabilityManifestId !==
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.id ||
      connection.capabilityManifestHash !==
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash
    ) {
      throw new GitHubConnectorError(
        "GitHub connection is outside the authenticated connector scope.",
        "scope_mismatch",
      );
    }
  }

  #assertDiscoveryConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!githubConnectionMayAttemptDiscoveryV1(connection.status)) {
      throw new GitHubConnectorError(
        "GitHub connection is outside the authenticated connector scope.",
        "scope_mismatch",
      );
    }
  }

  #assertReadConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!githubConnectionMayResolveReadAuthorityV1(connection.status)) {
      throw new GitHubConnectorError(
        "GitHub connection is outside the authenticated connector scope.",
        "scope_mismatch",
      );
    }
  }

  #assertReauthorisationConnection(connection: ConnectionProfileV1): void {
    this.#assertConnectionIdentity(connection);
    if (!githubConnectionMayBeReauthorisedV1(connection.status)) {
      throw new GitHubConnectorError(
        "GitHub connection cannot be reauthorised.",
        "access_denied",
      );
    }
  }

  async #ensureTokenPrincipal(
    connection: ConnectionProfileV1,
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<void> {
    assertSignalActive(signal);
    const expected = connection.providerPrincipalId;
    if (expected === undefined) {
      throw new GitHubConnectorError(
        "GitHub connection identity must be reconciled before discovery.",
        "configuration",
      );
    }
    const accessTokenHash = sha256(accessToken);
    const verified = this.#verifiedPrincipals.get(connection.id);
    if (
      verified?.accessTokenHash === accessTokenHash &&
      verified.providerPrincipalId === expected
    ) {
      return;
    }
    await this.#observeTokenPrincipal(connection, accessToken, signal);
  }

  async #observeTokenPrincipal(
    connection: ConnectionProfileV1,
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly displayIdentity: string;
    readonly providerPrincipalId: string;
  }> {
    const response = await this.#apiRequest(
      "/user",
      accessToken,
      MAX_JSON_BYTES,
      undefined,
      signal,
    );
    const user = asRecord(response.value, "GitHub user");
    const providerPrincipalId = requiredNumericId(user, "id");
    if (
      connection.providerPrincipalId !== undefined &&
      providerPrincipalId !== connection.providerPrincipalId
    ) {
      throw new GitHubConnectorError(
        "GitHub credential returned a different account.",
        "access_denied",
      );
    }
    const displayIdentity = boundedText(
      requiredString(user, "login"),
      240,
      "GitHub login",
    );
    this.#verifiedPrincipals.set(connection.id, {
      accessTokenHash: sha256(accessToken),
      providerPrincipalId,
    });
    return { displayIdentity, providerPrincipalId };
  }

  #assertAuthority(
    authority: DeveloperReadAuthorityV1,
    method:
      | "github.checks.read"
      | "github.pull_request.snapshot"
      | "github.repository.snapshot",
  ): void {
    this.#assertReadConnection(authority.connection);
    if (
      authority.manifest.manifestHash !==
        GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.manifestHash ||
      authority.grant.provider !== "github" ||
      authority.grant.resourceKind !== "github_repository" ||
      !sameScope(authority.grant.scope, this.#workspaceScope) ||
      !authority.manifest.allowedMethods.includes(method) ||
      !authority.grant.capabilityMethods.includes(method) ||
      authority.permission.connectionId !== authority.connection.id ||
      authority.permission.resourceGrantId !== authority.grant.id ||
      authority.permission.status !== "active" ||
      (authority.connection.providerPrincipalId !== undefined &&
        authority.permission.providerPrincipalId !==
          authority.connection.providerPrincipalId)
    ) {
      throw new GitHubConnectorError(
        "GitHub read authority is invalid.",
        "access_denied",
      );
    }
  }

  /**
   * Retries a request a bounded number of times when GitHub says to wait.
   *
   * A single repository sync makes one API call per file, and GitHub's
   * secondary rate limit exists precisely to slow that pattern down, not to
   * refuse it permanently. Failing the whole review on the first such response
   * treated a request to wait as a request to give up.
   */
  async #retrying<T>(
    attempt: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let tried = 0; ; tried += 1) {
      assertSignalActive(signal);
      try {
        return await attempt();
      } catch (error) {
        if (
          !(error instanceof GitHubConnectorError) ||
          error.code !== "rate_limited" ||
          tried >= MAX_RATE_LIMIT_RETRIES
        ) {
          throw error;
        }
        const waitMs = Math.max(
          0,
          Math.min(
            error.retryAt
              ? Date.parse(error.retryAt) - this.#now().getTime()
              : DEFAULT_RETRY_WAIT_MS,
            MAX_RETRY_WAIT_MS,
          ),
        );
        await sleep(waitMs, signal);
      }
    }
  }

  /**
   * The owner/name path for a repository this installation can reach.
   *
   * GitHub Apps are refused on /repositories/{id}: it is not one of the
   * endpoints a user-to-server token may use, so every call built that way
   * came back 403 while the installation-scoped listing succeeded. The
   * documented path is /repos/{owner}/{repo}, and the installation listing
   * already tells us both parts.
   */
  async #repositoryPath(
    providerRepositoryId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.#repositoryPaths.get(providerRepositoryId);
    if (cached) return cached;
    // Use the token already selected for this complete operation. A content
    // generation therefore never reaches sideways into account discovery, and
    // repository inspection does not mix two independently rotating tokens.
    const match = (
      await this.#listRepositoriesWithToken(token, undefined, signal)
    ).find(
      (candidate) => candidate.providerRepositoryId === providerRepositoryId,
    );
    if (!match) {
      throw new GitHubConnectorError(
        "GitHub repository is not part of this installation.",
        "access_denied",
      );
    }
    const path = `/repos/${match.fullName}`;
    this.#repositoryPaths.set(providerRepositoryId, path);
    return path;
  }

  async #apiRequest(
    route: string,
    accessToken: string,
    maximumBytes = MAX_JSON_BYTES,
    cacheKey?: string,
    callerSignal?: AbortSignal,
  ): Promise<ProviderResponse<unknown>> {
    if (
      !route.startsWith("/") ||
      route.startsWith("//") ||
      /[\r\n]/u.test(route)
    ) {
      throw new GitHubConnectorError(
        "GitHub route is invalid.",
        "configuration",
      );
    }
    const url = new URL(route, PROVIDER_ORIGIN);
    if (
      url.origin !== PROVIDER_ORIGIN ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new GitHubConnectorError(
        "GitHub route escaped the approved API.",
        "configuration",
      );
    }
    const cached = cacheKey ? this.#etagCache.get(cacheKey) : undefined;
    const response = await this.#retrying(
      () =>
        this.#request(
          url.toString(),
          {
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${accessToken}`,
              ...(cached ? { "if-none-match": cached.etag } : {}),
              "user-agent": USER_AGENT,
              "x-github-api-version": API_VERSION,
            },
            method: "GET",
            redirect: "manual",
          },
          maximumBytes,
          cached,
          callerSignal,
        ),
      callerSignal,
    );
    if (cacheKey && response.etag) {
      this.#etagCache.set(cacheKey, {
        etag: response.etag,
        value: response.value,
      });
    }
    return response;
  }

  async #publicRequest(
    url: string,
    init: RequestInit,
    maximumBytes: number,
    callerSignal?: AbortSignal,
  ): Promise<ProviderResponse<unknown>> {
    const parsed = new URL(url);
    if (
      parsed.origin !== LOGIN_ORIGIN ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    ) {
      throw new GitHubConnectorError(
        "GitHub authorisation route is invalid.",
        "configuration",
      );
    }
    return this.#request(
      url,
      { ...init, redirect: "manual" },
      maximumBytes,
      undefined,
      callerSignal,
    );
  }

  async #request(
    url: string,
    init: RequestInit,
    maximumBytes: number,
    cached?: { readonly etag: string; readonly value: unknown },
    callerSignal?: AbortSignal,
  ): Promise<ProviderResponse<unknown>> {
    assertSignalActive(callerSignal);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    const abortFromCaller = () => controller.abort();
    callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
    try {
      const response = await this.#fetch(url, {
        ...init,
        signal: controller.signal,
      });
      const rateLimit = parseRateLimit(response.headers);
      if (response.status === 304 && cached) {
        return {
          etag: cached.etag,
          ...(response.headers.get("x-oauth-scopes")
            ? {
                oauthScopes: splitScopeHeader(
                  response.headers.get("x-oauth-scopes")!,
                ),
              }
            : {}),
          rateLimit,
          ...(response.headers.get("x-github-request-id")
            ? {
                requestId: boundedHeader(
                  response.headers.get("x-github-request-id")!,
                  256,
                ),
              }
            : {}),
          value: cached.value,
        };
      }
      if (response.status === 401) {
        throw new GitHubConnectorError(
          "GitHub credential is no longer valid.",
          "token_expired",
        );
      }
      if (
        response.status === 429 ||
        (response.status === 403 &&
          (rateLimit.remaining === 0 || response.headers.has("retry-after")))
      ) {
        const retryAt =
          rateLimit.resetAt ?? retryAfter(response.headers, this.#now());
        throw new GitHubConnectorError(
          "GitHub request is rate limited or denied.",
          "rate_limited",
          retryAt,
        );
      }
      if (response.status === 403) {
        // GitHub's secondary rate limit - triggered by many requests in quick
        // succession, which fetching one blob per file in a real repository
        // does - is signalled in the response body, not always with a
        // Retry-After header or an exhausted primary quota. Reading the
        // primary limiter's absence as "denied" made a transient overload look
        // like a permanent, unfixable refusal.
        const body = await boundedJson(
          response,
          Math.min(maximumBytes, MAX_JSON_BYTES),
          controller.signal,
        ).catch(() => undefined);
        const message =
          isRecord(body) && typeof body["message"] === "string"
            ? body["message"]
            : "";
        if (/secondary rate limit|abuse detection/iu.test(message)) {
          throw new GitHubConnectorError(
            "GitHub request is rate limited or denied.",
            "rate_limited",
            retryAfter(response.headers, this.#now()),
          );
        }
        // The path is named. A 403 on one endpoint while others succeed is a
        // statement about that endpoint, and without knowing which call was
        // refused the only remaining move is guesswork.
        throw new GitHubConnectorError(
          `GitHub denied access to ${safeRoutePath(url)}.`,
          "access_denied",
        );
      }
      if (!response.ok) {
        throw new GitHubConnectorError(
          response.status === 404
            ? "GitHub resource is unavailable to this connection."
            : "GitHub provider request failed.",
          response.status === 404
            ? "access_denied"
            : "invalid_provider_response",
        );
      }
      return {
        ...(response.headers.get("etag")
          ? { etag: boundedHeader(response.headers.get("etag")!, 512) }
          : {}),
        ...(response.headers.get("x-oauth-scopes")
          ? {
              oauthScopes: splitScopeHeader(
                boundedHeader(response.headers.get("x-oauth-scopes")!, 4_096),
              ),
            }
          : {}),
        rateLimit,
        ...(response.headers.get("x-github-request-id")
          ? {
              requestId: boundedHeader(
                response.headers.get("x-github-request-id")!,
                256,
              ),
            }
          : {}),
        value: await boundedJson(response, maximumBytes, controller.signal),
      };
    } catch (error) {
      if (error instanceof GitHubConnectorError) throw error;
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new DOMException("The GitHub request was cancelled.", "AbortError");
      }
      if (controller.signal.aborted) {
        throw new GitHubConnectorError(
          "GitHub request timed out.",
          "invalid_provider_response",
        );
      }
      throw new GitHubConnectorError(
        "GitHub provider is unavailable.",
        "invalid_provider_response",
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

export class GitHubDevelopmentRuntime {
  readonly #connector: GitHubConnector;
  readonly #now: () => Date;
  readonly #repository: DeveloperIntelligenceRepository;

  constructor(options: {
    readonly connector: GitHubConnector;
    readonly now?: () => Date;
    readonly repository: DeveloperIntelligenceRepository;
  }) {
    this.#connector = options.connector;
    this.#now = options.now ?? (() => new Date());
    this.#repository = options.repository;
  }

  registerConnection(
    connection: GitHubConnectionResultV1,
    idempotencyKey: string,
  ): ConnectionProfileV1 {
    return this.#repository.upsertConnection(
      connection.profile,
      idempotencyKey,
    );
  }

  async listRepositories(
    connectionId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly GitHubRepositoryDescriptorV1[]> {
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === connectionId);
    if (!connection)
      throw new DeveloperIntelligenceError("GitHub connection is unavailable.");
    return this.#connector.listRepositories(connection, options);
  }

  /**
   * The identity a fresh grant should take.
   *
   * Reuses the deterministic identity while it is unused or still active, so
   * repeat grants stay idempotent. Only when a grant of that identity has been
   * revoked does a new generation begin, leaving the withdrawn record intact.
   */
  #nextGrantIdentity(baseGrantId: string): string {
    const grants = this.#repository.listGrants();
    let candidate = baseGrantId;
    for (
      let generation = 2;
      generation <= MAX_GRANT_GENERATIONS;
      generation += 1
    ) {
      const existing = grants.find((grant) => grant.id === candidate);
      if (!existing || existing.status !== "revoked") return candidate;
      candidate = `${baseGrantId}_g${generation}`;
    }
    throw new DeveloperIntelligenceError(
      "This repository has been granted and revoked too many times.",
    );
  }

  async grantRepository(input: {
    readonly classificationCeiling: ResourceGrantV1["classificationCeiling"];
    readonly connectionId: string;
    readonly idempotencyKey: string;
    readonly providerRepositoryId: string;
    readonly selectors?: ResourceGrantV1["selectors"];
    readonly signal?: AbortSignal;
  }): Promise<ResourceGrantV1> {
    assertSignalActive(input.signal);
    const connection = this.#repository
      .listConnections()
      .find((candidate) => candidate.id === input.connectionId);
    if (!connection)
      throw new DeveloperIntelligenceError("GitHub connection is unavailable.");
    const inspected = await this.#connector.inspectRepository(
      connection,
      input.providerRepositoryId,
      { signal: input.signal },
    );
    assertSignalActive(input.signal);
    // A revoked grant is an immutable record of a decision that was withdrawn,
    // so it is never reactivated. Granting again is a new decision and takes a
    // new identity: without this, one withdrawal - including one caused by a
    // transient provider error - permanently barred that connection from ever
    // reading that repository again.
    const grantId = this.#nextGrantIdentity(
      inspected.permission.resourceGrantId,
    );
    const permission =
      grantId === inspected.permission.resourceGrantId
        ? inspected.permission
        : {
            ...inspected.permission,
            hash: developerPermissionSnapshotHashV1({
              checkedAt: inspected.permission.checkedAt,
              connectionId: inspected.permission.connectionId,
              contractVersion: inspected.permission.contractVersion,
              providerPermissions: inspected.permission.providerPermissions,
              providerPrincipalId: inspected.permission.providerPrincipalId,
              resourceGrantId: grantId,
              status: inspected.permission.status,
            }),
            resourceGrantId: grantId,
          };
    const now = permission.checkedAt;
    const grant: ResourceGrantV1 = {
      capabilityMethods: [
        ...GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods,
      ],
      checkedAt: now,
      classificationCeiling: input.classificationCeiling,
      connectionId: connection.id,
      contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
      displayName: inspected.descriptor.fullName,
      grantedAt: now,
      id: grantId,
      provider: "github",
      providerParentResourceId: inspected.descriptor.ownerLogin,
      providerResourceId: inspected.descriptor.providerRepositoryId,
      resourceKind: "github_repository",
      scope: this.#connector.workspaceScope(),
      selectors: input.selectors ?? [],
      status: "active",
    };
    assertResourceGrantV1(grant);
    this.#repository.upsertGrant(grant, `${input.idempotencyKey}_grant`);
    this.#repository.recordPermission(
      permission,
      `${input.idempotencyKey}_permission`,
    );
    return grant;
  }

  async syncRepository(input: {
    readonly connectionId: string;
    readonly grantId: string;
    readonly idempotencyKey: string;
    readonly includeChecks?: boolean;
    readonly pullRequestNumber?: number;
    readonly ref?: string;
    readonly signal?: AbortSignal;
  }): Promise<SnapshotIdentityV1> {
    const requested = ["github.repository.snapshot"] as const;
    const methods: (typeof GITHUB_DEVELOPER_CAPABILITY_MANIFEST_V1.allowedMethods)[number][] =
      [...requested];
    if (input.pullRequestNumber !== undefined)
      methods.push("github.pull_request.snapshot");
    if (input.includeChecks) methods.push("github.checks.read");
    let authority: DeveloperReadAuthorityV1 | undefined;
    for (const method of methods) {
      authority = this.#repository.resolveReadAuthority(
        { connectionId: input.connectionId, grantId: input.grantId, method },
        this.#now(),
      );
    }
    let generation: DeveloperEvidenceGenerationV1;
    try {
      generation = await this.#connector.freeze(authority!, {
        ...(input.includeChecks !== undefined
          ? { includeChecks: input.includeChecks }
          : {}),
        ...(input.pullRequestNumber !== undefined
          ? { pullRequestNumber: input.pullRequestNumber }
          : {}),
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (error instanceof GitHubConnectorError) {
        this.#recordConnectorFailure(
          authority!,
          error,
          `${input.idempotencyKey}_failure`,
        );
      }
      throw error;
    }
    const snapshot = this.#repository.commitEvidenceGeneration(
      generation,
      input.idempotencyKey,
      this.#now(),
    );
    // The snapshot keeps the timestamp of the observation that first created
    // its immutable identity, so grant health records this observation instead.
    // Account health belongs to account discovery and must not be overwritten
    // by one repository's result.
    const observedAt = this.#now().toISOString();
    const previousHealth = this.#repository.grantHealth(input.grantId);
    const complete = snapshot.status === "complete";
    const health: GitHubRepositoryGrantHealthV1 = {
      checkedAt: observedAt,
      connectionId: input.connectionId,
      contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
      ...(complete
        ? { lastSuccessfulSyncAt: observedAt }
        : previousHealth?.lastSuccessfulSyncAt
          ? { lastSuccessfulSyncAt: previousHealth.lastSuccessfulSyncAt }
          : {}),
      ...(complete ? {} : { errorCode: "snapshot_incomplete" }),
      resourceGrantId: input.grantId,
      status: complete ? "ready" : "degraded",
    };
    this.#repository.recordGrantHealth(
      health,
      `${input.idempotencyKey}_grant_health`,
    );
    return snapshot;
  }

  #recordConnectorFailure(
    authority: DeveloperReadAuthorityV1,
    error: GitHubConnectorError,
    idempotencyKey: string,
  ): void {
    const checkedAt = this.#now().toISOString();
    const previousGrantHealth = this.#repository.grantHealth(
      authority.grant.id,
    );
    if (error.code === "access_denied") {
      this.#repository.revokeGrant(
        authority.grant.id,
        checkedAt,
        `${idempotencyKey}_grant`,
      );
      this.#repository.recordPermission(
        replacePermissionStatus(authority.permission, checkedAt, "revoked"),
        `${idempotencyKey}_permission`,
      );
    } else if (error.code === "token_expired") {
      this.#repository.upsertConnection(
        {
          ...authority.connection,
          checkedAt,
          status: "needs_reauthorisation",
        },
        `${idempotencyKey}_connection`,
      );
      this.#repository.recordPermission(
        replacePermissionStatus(authority.permission, checkedAt, "expired"),
        `${idempotencyKey}_permission`,
      );
    }

    // Token expiry and provider-wide rate limiting affect account-level
    // discovery as well as this grant. All other repository failures stay on
    // their exact grant so one repository cannot hide healthy siblings.
    if (error.code === "token_expired" || error.code === "rate_limited") {
      const previousAccountHealth = this.#repository.accountHealth(
        authority.connection.id,
      );
      const accountHealth: DeveloperConnectorHealthV1 = {
        checkedAt,
        connectionId: authority.connection.id,
        contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
        errorCode:
          error.code === "token_expired" ? "token_expired" : "rate_limited",
        ...(previousAccountHealth?.lastSuccessfulSyncAt
          ? {
              lastSuccessfulSyncAt: previousAccountHealth.lastSuccessfulSyncAt,
            }
          : {}),
        ...(error.retryAt ? { retryAt: error.retryAt } : {}),
        status:
          error.code === "token_expired"
            ? "needs_reauthorisation"
            : "rate_limited",
      };
      this.#repository.recordAccountHealth(
        accountHealth,
        `${idempotencyKey}_account_health`,
      );
    }

    const grantErrorCode: GitHubRepositoryGrantHealthErrorCodeV1 =
      error.code === "access_denied"
        ? "access_denied"
        : error.code === "token_expired"
          ? "permission_expired"
          : error.code === "rate_limited"
            ? "rate_limited"
            : error.code === "invalid_provider_response"
              ? "provider_unavailable"
              : "sync_failed";
    const grantHealth: GitHubRepositoryGrantHealthV1 = {
      checkedAt,
      connectionId: authority.connection.id,
      contractVersion: GITHUB_REPOSITORY_GRANT_HEALTH_V1_CONTRACT_VERSION,
      errorCode: grantErrorCode,
      ...(previousGrantHealth?.lastSuccessfulSyncAt
        ? { lastSuccessfulSyncAt: previousGrantHealth.lastSuccessfulSyncAt }
        : {}),
      ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      resourceGrantId: authority.grant.id,
      status: error.code === "access_denied" ? "revoked" : "degraded",
    };
    this.#repository.recordGrantHealth(
      grantHealth,
      `${idempotencyKey}_grant_health`,
    );
  }
}

function buildGeneration(
  authority: DeveloperReadAuthorityV1,
  material: FrozenGitHubMaterial,
  now: Date,
): DeveloperEvidenceGenerationV1 {
  const createdAt = now.toISOString();
  const payloadDrafts = material.records.map((item) => {
    const bytes = Buffer.from(stableJson(item.payload), "utf8");
    const hash = sha256Bytes(bytes);
    const payload: DeveloperEvidencePayloadV1 = {
      bytesBase64: bytes.toString("base64"),
      mimeType: item.mimeType,
      sha256: hash,
      sizeBytes: bytes.byteLength,
    };
    return { hash, item, payload };
  });
  const evidenceRootHash = sha256(
    stableJson(payloadDrafts.map((draft) => draft.hash).sort()),
  );
  const snapshotSeed = {
    commitSha: material.commitSha,
    connectionId: authority.connection.id,
    evidenceRootHash,
    grantId: authority.grant.id,
    scope: authority.grant.scope,
  };
  const snapshotId = `snapshot_gh_${sha256(stableJson(snapshotSeed)).slice(0, 32)}`;
  const component = {
    connectionId: authority.connection.id,
    evidenceGeneration: 1,
    evidenceRootHash,
    provider: "github" as const,
    providerResourceVersion: material.commitSha,
    resourceGrantId: authority.grant.id,
  };
  const snapshot: SnapshotIdentityV1 = {
    components: [component],
    contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
    createdAt,
    id: snapshotId,
    manifestHash: sha256(stableJson([component])),
    scope: authority.grant.scope,
    status: material.complete ? "complete" : "incomplete",
  };
  const entries: DeveloperEvidenceEntryV1[] = payloadDrafts.map(
    ({ hash, item, payload }) => {
      // Scoped to the snapshot it belongs to, because the envelope below
      // embeds that snapshot. Without it, re-indexing a repository in which
      // any file changed gave every *unchanged* file the same evidence id as
      // before while its envelope now named a new snapshot, and the immutable
      // evidence store rightly refused the contradiction - so a repository
      // could be indexed once and never successfully re-indexed again. An
      // unchanged repository still yields the same snapshot id and therefore
      // the same evidence ids, so a re-observation stays idempotent.
      const evidenceId = `evidence_gh_${sha256(`${authority.grant.id}:${snapshotId}:${item.kind}:${item.objectId}:${item.providerVersion}:${hash}`).slice(0, 32)}`;
      const envelope: EvidenceEnvelopeV1 = {
        // Repository privacy is provider-owned evidence, not a renderer label.
        // A private repository is confidential at minimum. The grant decides
        // whether that evidence is eligible; it never relabels source in
        // either direction.
        classification: material.isPrivate ? "confidential" : "internal",
        connectionId: authority.connection.id,
        contractVersion: DEVELOPER_EVIDENCE_V1_CONTRACT_VERSION,
        createdAt,
        freshness: {
          generation: 1,
          observedAt: createdAt,
          ...(item.providerModifiedAt
            ? { providerModifiedAt: item.providerModifiedAt }
            : {}),
          staleAfter: new Date(now.getTime() + STALE_AFTER_MS).toISOString(),
          state: "fresh",
        },
        hash,
        id: evidenceId,
        kind: item.kind,
        locator: {
          contentHash: hash,
          provider: "github",
          providerObjectId: item.objectId,
          providerVersion: item.providerVersion,
          resourceGrantId: authority.grant.id,
          snapshotId,
        },
        mimeType: item.mimeType,
        payloadRef: `payload_gh_${sha256(`${authority.grant.id}:${hash}`).slice(0, 32)}`,
        permissionSnapshot: authority.permission,
        provider: "github",
        redactions: item.redactions ?? [],
        resourceGrantId: authority.grant.id,
        scope: authority.grant.scope,
        sizeBytes: payload.sizeBytes,
        sourceTrust: "external_untrusted",
        truncation: item.truncation,
      };
      return { envelope, payload };
    },
  );
  const cursor: DeveloperConnectorSyncCursorV1 = {
    connectionId: authority.connection.id,
    contractVersion: DEVELOPER_CONNECTION_V1_CONTRACT_VERSION,
    cursorRef: `cursor_gh_${sha256(material.cursorSeed).slice(0, 32)}`,
    generation: 1,
    id: `cursor_gh_${sha256(`${authority.grant.id}:${material.commitSha}`).slice(0, 32)}`,
    resourceGrantId: authority.grant.id,
    scope: authority.grant.scope,
    snapshotId,
    updatedAt: createdAt,
  };
  return { cursors: [cursor], entries, snapshot };
}

function record(
  kind: DeveloperEvidenceKindV1,
  objectId: string,
  providerVersion: string,
  payload: unknown,
  truncation: EvidenceTruncationV1 = { truncated: false },
): GitHubSnapshotRecord {
  const redacted = redactPayload(payload);
  return {
    kind,
    mimeType: "application/json",
    objectId,
    payload: redacted.value,
    providerVersion,
    ...(redacted.count > 0
      ? { redactions: [{ count: redacted.count, kind: "secret_like" }] }
      : {}),
    truncation,
  };
}

function normaliseGitHubPullFile(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return {
    additions: optionalNumber(value.additions),
    changes: optionalNumber(value.changes),
    deletions: optionalNumber(value.deletions),
    filename: canonicalRepositoryPath(requiredString(value, "filename")),
    ...(optionalBoundedText(value.patch, 256 * 1024)
      ? { patch: optionalBoundedText(value.patch, 256 * 1024) }
      : {}),
    sha: requiredSha(value, "sha"),
    status: boundedText(
      requiredString(value, "status"),
      64,
      "GitHub file status",
    ),
  };
}

function normaliseGitHubComment(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const user = asRecord(value.user, "GitHub comment user");
  return {
    body: optionalBoundedText(value.body, 128 * 1024) ?? "",
    createdAt: optionalBoundedText(value.created_at, 64) ?? "",
    id: requiredNumericId(value, "id"),
    user: boundedText(requiredString(user, "login"), 240, "GitHub user login"),
  };
}

function normaliseGitHubReview(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const user = asRecord(value.user, "GitHub review user");
  return {
    body: optionalBoundedText(value.body, 128 * 1024) ?? "",
    id: requiredNumericId(value, "id"),
    state: boundedText(
      requiredString(value, "state"),
      64,
      "GitHub review state",
    ),
    submittedAt: optionalBoundedText(value.submitted_at, 64) ?? "",
    user: boundedText(requiredString(user, "login"), 240, "GitHub user login"),
  };
}

function normaliseGitHubCheckRun(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return {
    completedAt: optionalBoundedText(value.completed_at, 64) ?? "",
    conclusion: optionalBoundedText(value.conclusion, 64) ?? "",
    id: requiredNumericId(value, "id"),
    name: boundedText(requiredString(value, "name"), 512, "GitHub check name"),
    startedAt: optionalBoundedText(value.started_at, 64) ?? "",
    status: boundedText(
      requiredString(value, "status"),
      64,
      "GitHub check status",
    ),
  };
}

function normaliseGitHubWorkflowRun(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return {
    conclusion: optionalBoundedText(value.conclusion, 64) ?? "",
    createdAt: optionalBoundedText(value.created_at, 64) ?? "",
    event: boundedText(
      requiredString(value, "event"),
      128,
      "GitHub workflow event",
    ),
    headSha: requiredSha(value, "head_sha"),
    id: requiredNumericId(value, "id"),
    name: boundedText(
      requiredString(value, "name"),
      512,
      "GitHub workflow name",
    ),
    runNumber: boundedInteger(value.run_number, 1, 2_147_483_647),
    status: boundedText(
      requiredString(value, "status"),
      64,
      "GitHub workflow status",
    ),
    updatedAt: optionalBoundedText(value.updated_at, 64) ?? "",
  };
}

function redactPayload(value: unknown): {
  readonly count: number;
  readonly value: unknown;
} {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) {
    let count = 0;
    const items = value.map((item) => {
      const redacted = redactPayload(item);
      count += redacted.count;
      return redacted.value;
    });
    return { count, value: items };
  }
  if (isRecord(value)) {
    let count = 0;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (
        typeof item === "string" &&
        /(?:authorization|cookie|password|private[_-]?key|refresh[_-]?token|access[_-]?token|api[_-]?key|client[_-]?secret)/iu.test(
          key,
        )
      ) {
        output[key] = "[REDACTED]";
        count += 1;
        continue;
      }
      const redacted = redactPayload(item);
      output[key] = redacted.value;
      count += redacted.count;
    }
    return { count, value: output };
  }
  return { count: 0, value };
}

function redactString(value: string): {
  readonly count: number;
  readonly value: string;
} {
  let count = 0;
  const patterns = [
    /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})\b/gu,
    /\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/giu,
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^\s"',;]{8,}["']?/giu,
  ];
  let result = value;
  patterns.forEach((pattern, index) => {
    result = result.replace(pattern, (_match, prefix: string | undefined) => {
      count += 1;
      return index === 2 && typeof prefix === "string"
        ? `${prefix}[REDACTED]`
        : "[REDACTED]";
    });
  });
  return { count, value: result };
}

function repositoryDescriptor(value: unknown): GitHubRepositoryDescriptorV1 {
  const repository = asRecord(value, "GitHub repository");
  const owner = asRecord(repository.owner, "GitHub repository owner");
  return {
    defaultBranch: boundedRef(requiredString(repository, "default_branch")),
    fullName: boundedText(
      requiredString(repository, "full_name"),
      240,
      "repository name",
    ),
    isPrivate: repository.private === true,
    name: boundedText(
      requiredString(repository, "name"),
      240,
      "repository name",
    ),
    ownerLogin: boundedText(
      requiredString(owner, "login"),
      240,
      "repository owner",
    ),
    providerRepositoryId: requiredNumericId(repository, "id"),
    webUrl: exactGitHubWebUrl(requiredString(repository, "html_url")),
  };
}

/** The same bounds `repositoryDescriptor` applies, sourced from Octokit's own typed response instead of raw JSON. */
function toRepositoryDescriptor(
  repository: GitHubTransportRepositoryV1,
): GitHubRepositoryDescriptorV1 {
  return {
    defaultBranch: boundedRef(repository.defaultBranch),
    fullName: boundedText(repository.fullName, 240, "repository name"),
    isPrivate: repository.isPrivate,
    name: boundedText(repository.name, 240, "repository name"),
    ownerLogin: boundedText(repository.ownerLogin, 240, "repository owner"),
    providerRepositoryId: numericId(
      repository.providerRepositoryId,
      "repository",
    ),
    webUrl: exactGitHubWebUrl(repository.webUrl),
  };
}

function numericId(value: number, label: string): string {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalidResponse(`GitHub ${label} identifier is invalid.`);
  }
  return String(value);
}

function repositoryOwner(fullName: string): string {
  const slash = fullName.indexOf("/");
  if (slash <= 0 || slash === fullName.length - 1) {
    throw invalidResponse("GitHub repository full name is invalid.");
  }
  return fullName.slice(0, slash);
}

function repositoryName(fullName: string): string {
  const slash = fullName.indexOf("/");
  if (slash <= 0 || slash === fullName.length - 1) {
    throw invalidResponse("GitHub repository full name is invalid.");
  }
  return fullName.slice(slash + 1);
}

/** Maps an archive extraction omission onto one of the evidence contract's own truncation reasons. */
function archiveOmissionTruncationReason(
  reason: string | undefined,
): "budget" | "provider_limit" | "size_limit" {
  if (reason === "entry_too_large") return "size_limit";
  if (reason === "budget") return "budget";
  return "provider_limit";
}

/**
 * Translates an Octokit transport failure into the same error codes the
 * hand-rolled request path already produces, so callers - token-retry,
 * rate-limit handling, health/status recording - do not need to know which
 * transport served a given call.
 */
function translateTransportError(
  error: unknown,
  now: Date,
): GitHubConnectorError {
  if (error instanceof GitHubConnectorError) return error;
  const status = errorStatus(error);
  const headers = errorHeaders(error);
  if (status === 401) {
    return new GitHubConnectorError(
      "GitHub credential is no longer valid.",
      "token_expired",
    );
  }
  if (status === 403 || status === 429) {
    const message =
      isRecord(error) && typeof error.message === "string" ? error.message : "";
    const rateLimited =
      status === 429 ||
      headers?.["x-ratelimit-remaining"] === "0" ||
      /secondary rate limit|abuse detection/iu.test(message);
    if (rateLimited) {
      const resetSeconds = optionalBoundedHeaderInteger(
        headers?.["x-ratelimit-reset"] ?? null,
      );
      const retrySeconds = optionalBoundedHeaderInteger(
        headers?.["retry-after"] ?? null,
      );
      const retryAt =
        resetSeconds !== undefined
          ? new Date(resetSeconds * 1_000).toISOString()
          : new Date(
              now.getTime() + Math.min(retrySeconds ?? 60, 3_600) * 1_000,
            ).toISOString();
      return new GitHubConnectorError(
        "GitHub request is rate limited or denied.",
        "rate_limited",
        retryAt,
      );
    }
    return new GitHubConnectorError(
      "GitHub denied access to the requested resource.",
      "access_denied",
    );
  }
  if (status === 404) {
    return new GitHubConnectorError(
      "GitHub resource is unavailable to this connection.",
      "access_denied",
    );
  }
  return new GitHubConnectorError(
    "GitHub provider request failed.",
    "invalid_provider_response",
  );
}

function errorStatus(error: unknown): number | undefined {
  return isRecord(error) && typeof error.status === "number"
    ? error.status
    : undefined;
}

function errorHeaders(error: unknown): Record<string, string> | undefined {
  if (!isRecord(error) || !isRecord(error.response)) return undefined;
  return isRecord(error.response.headers)
    ? (error.response.headers as Record<string, string>)
    : undefined;
}

function repositoryPermissions(
  repository: Record<string, unknown>,
  response: ProviderResponse<unknown>,
): readonly string[] {
  const result = new Set<string>();
  if (isRecord(repository.permissions)) {
    for (const [key, value] of Object.entries(repository.permissions)) {
      if (value === true && /^[a-z_]{1,64}$/u.test(key))
        result.add(`repository:${key}`);
    }
  }
  for (const scope of response.oauthScopes ?? []) result.add(`oauth:${scope}`);
  result.add(`rate-resource:${response.rateLimit.resource ?? "core"}`);
  return [...result].sort();
}

function treeEntries(value: unknown, prefix: string): GitHubTreeEntry[] {
  if (!Array.isArray(value) || value.length > MAX_TREE_ENTRIES) {
    throw invalidResponse("GitHub tree entries are invalid.");
  }
  return value.map((candidate) => {
    const entry = asRecord(candidate, "GitHub tree entry");
    const relative = canonicalRepositoryPath(requiredString(entry, "path"));
    const path = prefix ? `${prefix}/${relative}` : relative;
    const type = requiredString(entry, "type");
    if (!["blob", "commit", "tree"].includes(type)) {
      throw invalidResponse("GitHub tree entry type is invalid.");
    }
    return {
      mode: boundedText(requiredString(entry, "mode"), 16, "GitHub tree mode"),
      path,
      sha: requiredSha(entry, "sha"),
      ...(entry.size !== undefined
        ? { size: boundedInteger(entry.size, 0, 2_000_000_000) }
        : {}),
      type: type as GitHubTreeEntry["type"],
    };
  });
}

function fileBoundary(entry: GitHubTreeEntry): {
  readonly metadataOnly: boolean;
  readonly truncation: EvidenceTruncationV1;
} {
  if (
    entry.type === "commit" ||
    entry.mode === "160000" ||
    entry.mode === "120000"
  ) {
    return {
      metadataOnly: true,
      truncation: { reason: "binary_metadata_only", truncated: true },
    };
  }
  const lower = entry.path.toLowerCase();
  if (/(^|\/)(node_modules|vendor|third_party|dist|build)(\/|$)/u.test(lower)) {
    return {
      metadataOnly: true,
      truncation: { reason: "vendored_metadata_only", truncated: true },
    };
  }
  if (/(^|\/)(generated|coverage)(\/|$)|\.(min\.js|map|lock)$/u.test(lower)) {
    return {
      metadataOnly: true,
      truncation: { reason: "generated_metadata_only", truncated: true },
    };
  }
  if ((entry.size ?? 0) > MAX_FILE_BYTES) {
    return {
      metadataOnly: true,
      truncation: {
        originalBytes: entry.size,
        reason: "size_limit",
        truncated: true,
      },
    };
  }
  if (
    /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|exe|dll|wasm)$/u.test(
      lower,
    )
  ) {
    return {
      metadataOnly: true,
      truncation: {
        ...(entry.size !== undefined ? { originalBytes: entry.size } : {}),
        reason: "binary_metadata_only",
        truncated: true,
      },
    };
  }
  return { metadataOnly: false, truncation: { truncated: false } };
}

function selectedRef(grant: ResourceGrantV1): string | undefined {
  return grant.selectors.find(
    (selector) => selector.kind === "ref" || selector.kind === "branch",
  )?.value;
}

function githubGrantId(connectionId: string, repositoryId: string): string {
  return `grant_gh_${sha256(`${connectionId}:${repositoryId}`).slice(0, 32)}`;
}

function boundedShaList(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 128)
    throw invalidResponse("GitHub parent list is invalid.");
  return value.map((item) =>
    requiredSha(asRecord(item, "GitHub parent"), "sha"),
  );
}

function canonicalRepositoryPath(value: string): string {
  const path = boundedText(value, 4_096, "GitHub repository path");
  const segments = path.split("/");
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    /%2f|%5c/iu.test(path) ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /\p{C}/u.test(segment),
    )
  ) {
    throw invalidResponse("GitHub repository path is non-canonical.");
  }
  return path;
}

function exactGitHubWebUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username ||
    url.password ||
    url.hash ||
    url.hostname !== url.hostname.toLowerCase()
  ) {
    throw invalidResponse("GitHub deep link is invalid.");
  }
  return url.toString();
}

function exactLoginUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.origin !== LOGIN_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalidResponse("GitHub verification URL is invalid.");
  }
  return url.toString();
}

/**
 * The path of a request, for saying which call was refused.
 *
 * Path only: a query string can carry identifiers, and an error message is
 * read by a person and stored in a log.
 */
function safeRoutePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "the requested resource";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  assertSignalActive(signal);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The GitHub request was cancelled.", "AbortError"),
      );
    };
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function assertSignalActive(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The GitHub request was cancelled.", "AbortError");
}

function parseRateLimit(headers: Headers): GitHubRateLimitV1 {
  const limit = optionalBoundedHeaderInteger(headers.get("x-ratelimit-limit"));
  const remaining = optionalBoundedHeaderInteger(
    headers.get("x-ratelimit-remaining"),
  );
  const resetSeconds = optionalBoundedHeaderInteger(
    headers.get("x-ratelimit-reset"),
  );
  const resource = headers.get("x-ratelimit-resource");
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetSeconds !== undefined
      ? { resetAt: new Date(resetSeconds * 1_000).toISOString() }
      : {}),
    ...(resource ? { resource: boundedHeader(resource, 64) } : {}),
  };
}

function retryAfter(headers: Headers, now: Date): string {
  const seconds =
    optionalBoundedHeaderInteger(headers.get("retry-after")) ?? 60;
  return new Date(
    now.getTime() + Math.min(seconds, 3_600) * 1_000,
  ).toISOString();
}

async function boundedJson(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    throw invalidResponse("GitHub response exceeds the permitted size.");
  }
  if (!response.body)
    throw invalidResponse("GitHub response body is unavailable.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await readWithSignal(reader, signal);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw invalidResponse("GitHub response exceeds the permitted size.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
    ) as unknown;
  } catch (error) {
    if (error instanceof GitHubConnectorError) throw error;
    throw invalidResponse("GitHub returned invalid JSON.");
  }
}

async function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    await reader.cancel();
    throw new Error("GitHub request aborted.");
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      void reader.cancel();
      reject(new Error("GitHub request aborted."));
    };
    signal.addEventListener("abort", abort, { once: true });
    void reader.read().then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error instanceof Error ? error : new Error("Read failed."));
      },
    );
  });
}

function requiredToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 2_048 ||
    /\s/u.test(value)
  ) {
    throw new GitHubConnectorError(
      "GitHub credential is invalid.",
      "configuration",
    );
  }
  return value;
}

function boundedClientId(value: string): string {
  const result = boundedText(value.trim(), 256, "GitHub client id");
  if (!/^[A-Za-z0-9._-]+$/u.test(result)) {
    throw new GitHubConnectorError(
      "GitHub client id is invalid.",
      "configuration",
    );
  }
  return result;
}

function boundedRef(value: string): string {
  const result = boundedText(value.trim(), 1_024, "GitHub ref");
  if (
    /\p{C}|\.\.|@\{|[~^:?*[\\]/u.test(result) ||
    result.startsWith("-") ||
    result.endsWith(".") ||
    result.endsWith("/")
  ) {
    throw new GitHubConnectorError("GitHub ref is invalid.", "configuration");
  }
  return result;
}

function numericProviderId(value: string): string {
  if (!/^[1-9][0-9]{0,19}$/u.test(value)) {
    throw new GitHubConnectorError(
      "GitHub repository identifier is invalid.",
      "configuration",
    );
  }
  return value;
}

function requiredNumericId(
  value: Record<string, unknown>,
  key: string,
): string {
  if (
    typeof value[key] !== "number" ||
    !Number.isSafeInteger(value[key]) ||
    value[key] <= 0
  ) {
    throw invalidResponse(`GitHub response is missing ${key}.`);
  }
  return String(value[key]);
}

function requiredSha(value: Record<string, unknown>, key: string): string {
  const result = requiredString(value, key);
  if (!/^[a-f0-9]{40}$/u.test(result))
    throw invalidResponse(`GitHub ${key} is invalid.`);
  return result;
}

function requiredString(value: Record<string, unknown>, key: string): string {
  if (typeof value[key] !== "string" || !value[key]) {
    throw invalidResponse(`GitHub response is missing ${key}.`);
  }
  return boundedText(value[key], 256 * 1024, `GitHub ${key}`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function optionalBoundedText(
  value: unknown,
  maximum: number,
): string | undefined {
  return typeof value === "string"
    ? boundedText(value, maximum, "GitHub text")
    : undefined;
}

function optionalNestedString(
  value: Record<string, unknown>,
  parent: string,
  key: string,
): string | undefined {
  return isRecord(value[parent])
    ? optionalString(value[parent][key])
    : undefined;
}

function optionalNumber(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function boundedRecordArray(
  value: unknown,
  maximum: number,
  label: string,
): readonly Record<string, unknown>[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    !value.every(isRecord)
  ) {
    throw invalidResponse(`${label} is invalid.`);
  }
  return value;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidResponse(`${label} is invalid.`);
  return value;
}

function boundedOpaque(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string")
    throw invalidResponse(`GitHub ${label} is invalid.`);
  return boundedText(value, maximum, `GitHub ${label}`);
}

function boundedText(value: string, maximum: number, label: string): string {
  if (!value || value.length > maximum || value.includes("\u0000")) {
    throw invalidResponse(`${label} exceeds its permitted boundary.`);
  }
  return value;
}

function replacePermissionStatus(
  permission: ConnectorPermissionSnapshotV1,
  checkedAt: string,
  status: "expired" | "revoked",
): ConnectorPermissionSnapshotV1 {
  const seed = {
    checkedAt,
    connectionId: permission.connectionId,
    contractVersion: permission.contractVersion,
    ...(permission.expiresAt ? { expiresAt: permission.expiresAt } : {}),
    providerPermissions: permission.providerPermissions,
    providerPrincipalId: permission.providerPrincipalId,
    resourceGrantId: permission.resourceGrantId,
    status,
  };
  return { ...seed, hash: developerPermissionSnapshotHashV1(seed) };
}

function boundedHeader(value: string, maximum: number): string {
  if (!value || value.length > maximum || /[\r\n]/u.test(value)) {
    throw invalidResponse("GitHub response header is invalid.");
  }
  return value;
}

function optionalBoundedHeaderInteger(
  value: string | null,
): number | undefined {
  if (value === null || !/^[0-9]{1,12}$/u.test(value)) return undefined;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : undefined;
}

function boundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalidResponse(
      "GitHub numeric response is outside its permitted boundary.",
    );
  }
  return value;
}

function splitScopeHeader(value: string | undefined): readonly string[] {
  if (!value) return [];
  return unique(
    value
      .split(/[ ,]+/u)
      .map((item) => item.trim())
      .filter((item) => /^[A-Za-z0-9:_-]{1,128}$/u.test(item)),
  ).sort();
}

function gitBlobSha(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  return createHash("sha1").update(header).update(bytes).digest("hex");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameScope(left: CanonicalScopeV2, right: CanonicalScopeV2): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new GitHubConnectorError(`${label} is invalid.`, "configuration");
  }
}

function validTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new GitHubConnectorError(
      "GitHub request timeout is invalid.",
      "configuration",
    );
  }
  return value;
}

function invalidResponse(message: string): GitHubConnectorError {
  return new GitHubConnectorError(message, "invalid_provider_response");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value as Record<string, unknown>).forEach((item) =>
      deepFreeze(item),
    );
    Object.freeze(value);
  }
  return value;
}
