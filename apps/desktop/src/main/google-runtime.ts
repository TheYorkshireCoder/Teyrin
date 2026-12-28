import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { SafeStorage } from "electron";
import type {
  AccountConnectionV2,
  CanonicalScopeV2,
  ResourceOptionV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type * as GoogleConnectorModule from "@teyrin/google-connector" with {
  "resolution-mode": "import",
};
import type {
  GoogleConnectorAdapterV2,
  GoogleConnectorRepositoryV1,
  GoogleLiveClientV1,
  GooglePrincipalAccountStoreV1,
  GoogleRefreshCredentialBrokerV1,
} from "@teyrin/google-connector" with { "resolution-mode": "import" };

import { readGoogleClientSecret } from "./connector-auth.js";
import {
  safeConnectorStoreState,
  type DeveloperConnectorStoreStateV1,
} from "./connector-store-state.js";
import { startLoopbackOAuthReceiver } from "./oauth-callback.js";

const PRINCIPAL_ACCOUNTS_RESOURCE = "google_connector_accounts_v1";
const CONNECTOR_FABRIC_V2_CONTRACT_VERSION = "2026-08-20.1" as const;
const OAUTH_CALLBACK_PATH = "/google/callback" as const;
const OAUTH_TIMEOUT_MS = 5 * 60 * 1_000;
const GOOGLE_IDENTITY_SCOPE_ALIASES = new Set([
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
]);
const GOOGLE_APPROVED_SCOPES = new Set([
  ...GOOGLE_IDENTITY_SCOPE_ALIASES,
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/gmail.compose",
]);
const ALLOWLISTED_GOOGLE_OAUTH_ERROR_CODES = new Set([
  "access_denied",
  "admin_policy_enforced",
  "deleted_client",
  "disabled_client",
  "disallowed_useragent",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "org_internal",
  "redirect_uri_mismatch",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
]);
export const GOOGLE_WORKSPACE_SERVICES_V1 = [
  "gmail",
  "calendar",
  "drive",
] as const;

export type GoogleWorkspaceServiceV1 =
  (typeof GOOGLE_WORKSPACE_SERVICES_V1)[number];

export const GOOGLE_OAUTH_GUIDANCE = {
  missingClientSecret:
    "Google Workspace (Gmail, Calendar & Drive) needs a Google Desktop OAuth Client Secret. Open Connections -> Google Workspace -> OAuth setup to paste your Desktop Client ID and Client Secret from Google Cloud Console, or set TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET in your environment.",
  testingModeNotice:
    "Tip: Google Cloud apps left in Testing mode expire refresh tokens every 7 days. For personal use, open Google Cloud Console -> Google Auth Platform -> Audience and publish your app to Production so your sign-in stays connected (click Advanced -> Continue if Google shows an unverified personal app screen).",
} as const;

export const GOOGLE_OAUTH_ERROR_MESSAGES = {
  accessDenied:
    "Google blocked or cancelled sign-in. If your Google Cloud OAuth consent screen is in Testing mode, add your email under Audience -> Test users, or switch the app to Production for personal use so sign-ins stay connected beyond 7 days.",
  generic:
    "Google sign-in could not be completed. Return to Teyrin and try again.",
  invalidClient:
    "Google Desktop sign-in needs a valid Client Secret. Open Connections -> Google Workspace -> OAuth setup and enter your Desktop app Client ID and Client Secret from Google Cloud Console (or set TEYRIN_GOOGLE_OAUTH_CLIENT_SECRET).",
  invalidGrant:
    "Your Google sign-in expired or was revoked. If your Google Cloud OAuth consent screen is in Testing mode, Google expires refresh tokens after 7 days — switch to Production in Google Cloud Console -> Audience for personal use, then sign in again.",
  missingClientSecret: GOOGLE_OAUTH_GUIDANCE.missingClientSecret,
  missingRefreshToken:
    "Google did not return a refresh token. Remove Teyrin from your Google Account third-party access list and sign in again.",
  redirectUriMismatch:
    "Google rejected the loopback callback URL. Make sure your Google OAuth client type is set to Desktop app.",
} as const;

const PRESERVED_INTERNAL_GOOGLE_MESSAGES = new Set([
  "Google authorisation state did not match.",
  "Google returned scopes outside Teyrin's approved Workspace policy.",
  "Google identity response is incomplete.",
  "Google did not return the approved credential.",
  "Google access requires additional consent.",
  GOOGLE_OAUTH_ERROR_MESSAGES.missingClientSecret,
]);

interface PrincipalStateAccess {
  readonly load: <T>(resource: string) => T | undefined;
  readonly save: <T>(resource: string, payload: T) => void;
}

interface PrincipalGoogleStateV1 {
  readonly accounts: readonly AccountConnectionV2[];
  readonly replays: readonly {
    readonly idempotencyKey: string;
    readonly requestHash: string;
    readonly result: readonly AccountConnectionV2[];
  }[];
  readonly version: 1;
}

export interface GoogleResourceOptionViewV1 {
  readonly connectionId: string;
  readonly displayName: string;
  readonly id: string;
  readonly resourceKind: string;
}

export interface GoogleDesktopStateV1 {
  readonly resources: readonly GoogleResourceOptionViewV1[];
}

export interface GoogleOAuthConfigStatusV1 {
  readonly clientIdPreview?: string;
  readonly hasClientSecret: boolean;
  readonly hasCustomClientId: boolean;
  readonly includedServices?: readonly GoogleWorkspaceServiceV1[];
  readonly readyForSignIn?: boolean;
  readonly setupGuidance?: string;
  readonly testingModeNotice?: string;
}

export interface GoogleOAuthEncryption {
  readonly available: () => boolean;
  readonly decrypt: (encrypted: Buffer) => string;
  readonly encrypt: (plaintext: string) => Buffer;
}

export interface StoredGoogleOAuthClientConfigV1 {
  readonly clientId: string;
  readonly clientSecret?: string;
}

export interface GoogleDesktopRuntimeOptionsV1 {
  readonly clientSecret?: string;
  readonly encryption?: GoogleOAuthEncryption;
  readonly env?: NodeJS.ProcessEnv;
  readonly openExternal?: (url: string) => Promise<void>;
}

interface EncryptedOAuthConfigEnvelope {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

class GoogleMissingRefreshTokenError extends Error {
  readonly code = "missing_refresh_token" as const;

  constructor() {
    super(GOOGLE_OAUTH_ERROR_MESSAGES.missingRefreshToken);
    this.name = "GoogleMissingRefreshTokenError";
  }
}

/**
 * OS-encrypted persistence for a user-supplied Google Desktop OAuth Client ID
 * and optional Client Secret. Secrets stay in main and are never returned to
 * the renderer.
 */
export class GoogleOAuthClientConfigStore {
  #encryption: GoogleOAuthEncryption | undefined;
  readonly #path: string;

  constructor(options: {
    readonly encryption?: GoogleOAuthEncryption;
    readonly path: string;
  }) {
    this.#encryption = options.encryption;
    this.#path = options.path;
  }

  async load(): Promise<StoredGoogleOAuthClientConfigV1 | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.#path, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
    const encryption = await this.#resolveEncryption();
    if (!encryption.available()) {
      throw new Error(
        "Secure storage is unavailable for Google OAuth configuration.",
      );
    }
    try {
      const envelope = JSON.parse(raw) as unknown;
      if (
        !isRecord(envelope) ||
        envelope["version"] !== 1 ||
        envelope["algorithm"] !== "os-secure-storage" ||
        typeof envelope["ciphertext"] !== "string"
      ) {
        throw new Error("Invalid Google OAuth config envelope.");
      }
      const decrypted = encryption.decrypt(
        Buffer.from(envelope["ciphertext"], "base64"),
      );
      const parsed = JSON.parse(decrypted) as unknown;
      if (!isRecord(parsed) || typeof parsed["clientId"] !== "string") {
        throw new Error("Invalid Google OAuth config payload.");
      }
      const clientId = assertGoogleClientId(parsed["clientId"]);
      const clientSecret = normaliseOptionalGoogleClientSecret(
        typeof parsed["clientSecret"] === "string"
          ? parsed["clientSecret"]
          : undefined,
      );
      return {
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
      };
    } catch {
      throw new Error("Google OAuth configuration could not be decrypted.");
    }
  }

  async save(
    clientId: string,
    clientSecret?: string,
  ): Promise<StoredGoogleOAuthClientConfigV1> {
    const encryption = await this.#resolveEncryption();
    if (!encryption.available()) {
      throw new Error(
        "Secure storage is unavailable for Google OAuth configuration.",
      );
    }
    const normalizedClientId = assertGoogleClientId(clientId);
    const normalizedSecret = normaliseOptionalGoogleClientSecret(clientSecret);
    const payload: StoredGoogleOAuthClientConfigV1 = {
      clientId: normalizedClientId,
      ...(normalizedSecret ? { clientSecret: normalizedSecret } : {}),
    };
    const envelope: EncryptedOAuthConfigEnvelope = {
      algorithm: "os-secure-storage",
      ciphertext: encryption
        .encrypt(JSON.stringify(payload))
        .toString("base64"),
      version: 1,
    };
    await mkdir(dirname(this.#path), { recursive: true });
    const temporaryPath = `${this.#path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(envelope), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporaryPath, this.#path);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    return payload;
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.#path);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
  }

  async #resolveEncryption(): Promise<GoogleOAuthEncryption> {
    this.#encryption ??= await loadElectronSafeStorageEncryption();
    return this.#encryption;
  }
}

class PrincipalGoogleAccountStore implements GooglePrincipalAccountStoreV1 {
  readonly #principal: { readonly tenantId: string; readonly userId: string };
  readonly #state: PrincipalStateAccess;

  constructor(scope: CanonicalScopeV2, state: PrincipalStateAccess) {
    this.#principal = { tenantId: scope.tenantId, userId: scope.userId };
    this.#state = state;
    this.#assert(this.#load());
  }

  list(): readonly AccountConnectionV2[] {
    return structuredClone(this.#load().accounts);
  }

  mutate(
    idempotencyKey: string,
    request: unknown,
    update: (
      accounts: readonly AccountConnectionV2[],
    ) => readonly AccountConnectionV2[],
  ): readonly AccountConnectionV2[] {
    if (!/^[A-Za-z0-9._:-]{1,256}$/u.test(idempotencyKey)) {
      throw new TypeError("Google principal idempotency key is invalid.");
    }
    const current = this.#load();
    const requestHash = sha256(canonicalJson(request));
    const replay = current.replays.find(
      (item) => item.idempotencyKey === idempotencyKey,
    );
    if (replay) {
      if (replay.requestHash !== requestHash) {
        throw new TypeError(
          "Google principal idempotency key was reused with a changed request.",
        );
      }
      return structuredClone(replay.result);
    }
    const accounts = structuredClone(update(structuredClone(current.accounts)));
    const next: PrincipalGoogleStateV1 = {
      accounts,
      replays: [
        ...current.replays.slice(-255),
        { idempotencyKey, requestHash, result: accounts },
      ],
      version: 1,
    };
    this.#assert(next);
    this.#state.save(PRINCIPAL_ACCOUNTS_RESOURCE, next);
    return structuredClone(accounts);
  }

  #load(): PrincipalGoogleStateV1 {
    return (
      this.#state.load<PrincipalGoogleStateV1>(PRINCIPAL_ACCOUNTS_RESOURCE) ?? {
        accounts: [],
        replays: [],
        version: 1,
      }
    );
  }

  #assert(state: PrincipalGoogleStateV1): void {
    if (
      state.version !== 1 ||
      !Array.isArray(state.accounts) ||
      !Array.isArray(state.replays)
    ) {
      throw new TypeError("Google principal account state is invalid.");
    }
    for (const account of state.accounts) {
      assertGoogleAccount(account);
      if (
        account.provider !== "google" ||
        account.principal.tenantId !== this.#principal.tenantId ||
        account.principal.userId !== this.#principal.userId
      ) {
        throw new TypeError("Google account escaped its principal scope.");
      }
    }
    if (
      state.replays.length > 256 ||
      state.replays.some(
        (item) =>
          !/^[A-Za-z0-9._:-]{1,256}$/u.test(item.idempotencyKey) ||
          !/^[a-f0-9]{64}$/u.test(item.requestHash) ||
          !Array.isArray(item.result),
      )
    ) {
      throw new TypeError("Google principal replay state is invalid.");
    }
  }
}

class GoogleCredentialCustody {
  readonly #account: GoogleRefreshCredentialBrokerV1;
  readonly #workspace: GoogleRefreshCredentialBrokerV1;
  readonly #repository: GoogleConnectorRepositoryV1;

  constructor(options: {
    readonly account: GoogleRefreshCredentialBrokerV1;
    readonly repository: GoogleConnectorRepositoryV1;
    readonly workspace: GoogleRefreshCredentialBrokerV1;
  }) {
    this.#account = options.account;
    this.#repository = options.repository;
    this.#workspace = options.workspace;
  }

  async grantWorkspaceCredential(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<void> {
    const credential = await this.#account.issueGoogleRefreshCredential({
      connectionId: input.connectionId,
    });
    await this.#workspace.storeGoogleRefreshCredential({
      ...credential,
      connectionId: input.connectionId,
      grantId: input.grantId,
    });
  }

  async revokeWorkspaceCredential(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<void> {
    await this.#workspace.revokeGoogleCredential(input);
  }

  async revokeAccountCredential(connectionId: string): Promise<void> {
    await this.#account.revokeGoogleCredential({ connectionId });
    const grants = this.#repository
      .state()
      .grants.filter((grant) => grant.connectionId === connectionId);
    await Promise.all(
      grants.map((grant) =>
        this.#workspace.revokeGoogleCredential({
          connectionId,
          grantId: grant.id,
        }),
      ),
    );
  }
}

export class GoogleDesktopRuntime {
  readonly #accountBroker: GoogleRefreshCredentialBrokerV1;
  readonly #accounts: PrincipalGoogleAccountStore;
  readonly #adapter: GoogleConnectorAdapterV2;
  readonly #googleModule: typeof GoogleConnectorModule;
  readonly #live: GoogleLiveClientV1;
  readonly #oauthConfigStore: GoogleOAuthClientConfigStore;
  readonly #openExternal: (url: string) => Promise<void>;
  readonly #repository: GoogleConnectorRepositoryV1;
  #clientId: string;
  #clientSecret: string | undefined;
  #hasCustomClientId: boolean;
  #closed = false;
  #cancelAuthorisation: (() => void) | undefined;
  #pendingAuthorisation = false;
  #lastAuthorisedConnectionId: string | undefined;
  #resourceOptions: readonly ResourceOptionV2[] = [];

  private constructor(options: {
    readonly accountBroker: GoogleRefreshCredentialBrokerV1;
    readonly accounts: PrincipalGoogleAccountStore;
    readonly adapter: GoogleConnectorAdapterV2;
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly googleModule: typeof GoogleConnectorModule;
    readonly hasCustomClientId: boolean;
    readonly live: GoogleLiveClientV1;
    readonly oauthConfigStore: GoogleOAuthClientConfigStore;
    readonly openExternal: (url: string) => Promise<void>;
    readonly repository: GoogleConnectorRepositoryV1;
  }) {
    this.#accountBroker = options.accountBroker;
    this.#accounts = options.accounts;
    this.#adapter = options.adapter;
    this.#clientId = options.clientId;
    this.#clientSecret = options.clientSecret;
    this.#googleModule = options.googleModule;
    this.#hasCustomClientId = options.hasCustomClientId;
    this.#live = options.live;
    this.#oauthConfigStore = options.oauthConfigStore;
    this.#openExternal = options.openExternal;
    this.#repository = options.repository;
  }

  static async create(
    userDataDirectory: string,
    scope: CanonicalScopeV2,
    principalState: PrincipalStateAccess,
    clientId: string,
    options?: GoogleDesktopRuntimeOptionsV1,
  ): Promise<GoogleDesktopRuntime> {
    const encryption =
      options?.encryption ?? (await loadElectronSafeStorageEncryption());
    if (!encryption.available()) {
      throw new Error("Secure storage is unavailable for Google data.");
    }
    const defaultClientId = assertGoogleClientId(clientId);
    const [google, secrets] = await Promise.all([
      import("@teyrin/google-connector"),
      import("@teyrin/secret-broker"),
    ]);
    const workspaceDirectory = join(
      userDataDirectory,
      "secure",
      "workspaces",
      scope.workspaceId,
      "google",
    );
    const accountCredentialsDirectory = join(
      userDataDirectory,
      "secure",
      "account",
      "credentials",
      "google",
    );
    await mkdir(workspaceDirectory, { recursive: true });
    const oauthConfigStore = new GoogleOAuthClientConfigStore({
      encryption,
      path: join(accountCredentialsDirectory, "oauth-client-config.enc"),
    });
    const savedOAuthConfig = await oauthConfigStore.load();
    const envClientSecret = normaliseOptionalGoogleClientSecret(
      options?.clientSecret ?? readGoogleClientSecret(options?.env),
    );
    const activeClientId = savedOAuthConfig?.clientId ?? defaultClientId;
    const activeClientSecret = savedOAuthConfig
      ? (savedOAuthConfig.clientSecret ??
        (savedOAuthConfig.clientId === defaultClientId
          ? envClientSecret
          : undefined))
      : envClientSecret;

    const repository = google.GoogleConnectorRepositoryV1.create({
      databasePath: join(workspaceDirectory, "google.sqlite"),
      keyProvider: await createGoogleKeyProvider(
        join(workspaceDirectory, "google-state-key.enc"),
        encryption,
      ),
      profileId: `google-${scope.tenantId}-${scope.userId}-${scope.workspaceId}`,
      scope,
    });
    const accountBroker = new secrets.EncryptedFileGoogleSecretBroker({
      binding: `${scope.tenantId}:${scope.userId}`,
      directory: accountCredentialsDirectory,
      encryption,
    });
    const workspaceBroker = new secrets.EncryptedFileGoogleSecretBroker({
      binding: `${scope.tenantId}:${scope.userId}:${scope.workspaceId}`,
      directory: join(workspaceDirectory, "credentials"),
      encryption,
    });
    const accounts = new PrincipalGoogleAccountStore(scope, principalState);
    const runtimeReference: { value?: GoogleDesktopRuntime } = {};
    const transport = new google.GoogleOfficialReadTransportV1({
      principalAccessToken: async (connectionId, requestedScopes) => {
        if (!runtimeReference.value) {
          throw new Error("Google runtime is not ready.");
        }
        return runtimeReference.value.#mintAccessToken(accountBroker, {
          connectionId,
          requestedScopes,
        });
      },
      workspaceAccessToken: async (connectionId, grantId, requestedScopes) => {
        if (!runtimeReference.value) {
          throw new Error("Google runtime is not ready.");
        }
        return runtimeReference.value.#mintAccessToken(workspaceBroker, {
          connectionId,
          grantId,
          requestedScopes,
        });
      },
    });
    const custody = new GoogleCredentialCustody({
      account: accountBroker,
      repository,
      workspace: workspaceBroker,
    });
    const adapter = new google.GoogleConnectorAdapterV2({
      connectAccount: () => {
        if (!runtimeReference.value)
          throw new Error("Google runtime is not ready.");
        return runtimeReference.value.#authoriseAccount(google);
      },
      custody,
      principalAccounts: accounts,
      repository,
      scope,
      transport,
    });
    const runtime = new GoogleDesktopRuntime({
      accountBroker,
      accounts,
      adapter,
      clientId: activeClientId,
      ...(activeClientSecret ? { clientSecret: activeClientSecret } : {}),
      googleModule: google,
      hasCustomClientId: Boolean(savedOAuthConfig?.clientId),
      live: new google.GoogleLiveClientV1({
        accessToken: async (connectionId, requestedScopes) => {
          if (!runtimeReference.value) {
            throw new Error("Google runtime is not ready.");
          }
          return runtimeReference.value.#mintAccessToken(accountBroker, {
            connectionId,
            requestedScopes,
          });
        },
      }),
      oauthConfigStore,
      openExternal:
        options?.openExternal ??
        (async (url: string) => {
          const { shell } = await import("electron");
          return shell.openExternal(url);
        }),
      repository,
    });
    runtimeReference.value = runtime;
    return runtime;
  }

  /**
   * Stores a custom Google Desktop OAuth Client ID and optional Client Secret
   * in OS-encrypted safeStorage. Never returns the secret value.
   */
  async configureOAuthClient(
    clientId: string,
    clientSecret?: string,
  ): Promise<GoogleOAuthConfigStatusV1> {
    this.#assertOpen();
    const saved = await this.#oauthConfigStore.save(clientId, clientSecret);
    this.#clientId = saved.clientId;
    this.#clientSecret = saved.clientSecret;
    this.#hasCustomClientId = true;
    return this.oauthConfigStatus();
  }

  /** Safe non-secret status of Google Desktop OAuth client configuration. */
  oauthConfigStatus(): GoogleOAuthConfigStatusV1 {
    this.#assertOpen();
    const hasClientSecret = Boolean(this.#clientSecret);
    return {
      clientIdPreview: formatGoogleClientIdPreview(this.#clientId),
      hasClientSecret,
      hasCustomClientId: this.#hasCustomClientId,
      includedServices: GOOGLE_WORKSPACE_SERVICES_V1,
      readyForSignIn: hasClientSecret,
      ...(hasClientSecret
        ? {}
        : { setupGuidance: GOOGLE_OAUTH_GUIDANCE.missingClientSecret }),
      testingModeNotice: GOOGLE_OAUTH_GUIDANCE.testingModeNotice,
    };
  }

  /**
   * The connected account the chat tools act for, with its live client.
   * Tokens stay in the account broker; the client only receives them per call.
   */
  liveAccount():
    | {
        readonly client: GoogleLiveClientV1;
        readonly connectionId: string;
        readonly displayIdentity: string;
      }
    | undefined {
    if (this.#closed) return undefined;
    const account = this.#accounts
      .list()
      .find((candidate) => candidate.status === "connected");
    return account
      ? {
          client: this.#live,
          connectionId: account.id,
          displayIdentity: account.displayIdentity,
        }
      : undefined;
  }

  async getState(): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    return {
      resources: this.#resourceOptions.map((resource) => ({
        connectionId: resource.connectionId,
        displayName: resource.displayName,
        id: resource.id,
        resourceKind: resource.resourceKind,
      })),
    };
  }

  /** Accounts, grants and health, for main's one-record-per-account summary. */
  async connectorStoreState(): Promise<DeveloperConnectorStoreStateV1> {
    this.#assertOpen();
    const accounts = this.#accounts.list();
    const grants = this.#repository.state().grants;
    const health = await Promise.all(
      accounts.map((account) =>
        this.#adapter.health({
          connectionId: account.id,
          contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
          requestId: randomUUID(),
        }),
      ),
    );
    return safeConnectorStoreState({
      accounts,
      generations: this.#repository.state().generations,
      grants,
      health,
      manifests: [this.#adapter.manifest],
    });
  }

  async connect(): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    try {
      await this.#adapter.connect({
        contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      });
      return this.getState();
    } catch (error) {
      const connectionId = this.#lastAuthorisedConnectionId;
      if (
        connectionId &&
        !this.#accounts.list().some((account) => account.id === connectionId)
      ) {
        await this.#accountBroker.revokeGoogleCredential({ connectionId });
      }
      throw error;
    } finally {
      this.#lastAuthorisedConnectionId = undefined;
    }
  }

  async discoverResources(connectionId: string): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    this.#resourceOptions = await this.#adapter.discoverResources({
      connectionId: safeIdentifier(connectionId, "Google connection id"),
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: randomUUID(),
    });
    return this.getState();
  }

  resourceLabel(resourceOptionId: string): string {
    this.#assertOpen();
    const option = this.#resourceOptions.find(
      (candidate) => candidate.id === resourceOptionId,
    );
    if (!option) throw new TypeError("Google resource option is unavailable.");
    return option.displayName;
  }

  async grantResource(input: {
    readonly connectionId: string;
    readonly resourceOptionId: string;
  }): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    const connectionId = safeIdentifier(
      input.connectionId,
      "Google connection id",
    );
    const resourceOptionId = safeIdentifier(
      input.resourceOptionId,
      "Google resource option id",
    );
    this.resourceLabel(resourceOptionId);
    const grant = await this.#adapter.grantResource({
      classificationCeiling: "confidential",
      connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
      resourceOptionId,
    });
    await this.#adapter.sync({
      connectionId,
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: grant.id,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    return this.getState();
  }

  async sync(input: {
    readonly connectionId: string;
    readonly grantId: string;
  }): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    await this.#adapter.sync({
      connectionId: safeIdentifier(input.connectionId, "Google connection id"),
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      grantId: safeIdentifier(input.grantId, "Google grant id"),
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    return this.getState();
  }

  async disconnect(connectionId: string): Promise<GoogleDesktopStateV1> {
    this.#assertOpen();
    await this.#adapter.revoke({
      connectionId: safeIdentifier(connectionId, "Google connection id"),
      contractVersion: CONNECTOR_FABRIC_V2_CONTRACT_VERSION,
      requestId: randomUUID(),
      target: "account",
    });
    this.#resourceOptions = [];
    return this.getState();
  }

  close(): void {
    if (this.#closed) return;
    this.quiesce();
    this.#closed = true;
    this.#repository.close();
  }

  quiesce(): void {
    this.#cancelAuthorisation?.();
  }

  async #mintAccessToken(
    broker: GoogleRefreshCredentialBrokerV1,
    input: {
      readonly connectionId: string;
      readonly grantId?: string;
      readonly requestedScopes: readonly string[];
    },
  ): Promise<string> {
    const clientSecret = this.#clientSecret;
    if (!clientSecret) {
      return (await broker.issueGoogleAccessToken(input)).accessToken;
    }
    const credential = await broker.issueGoogleRefreshCredential({
      connectionId: input.connectionId,
      ...(input.grantId ? { grantId: input.grantId } : {}),
    });
    assertConsentedGoogleScopes(
      credential.grantedScopes,
      input.requestedScopes,
    );
    if (credential.clientId !== this.#clientId) {
      return (await broker.issueGoogleAccessToken(input)).accessToken;
    }
    try {
      const client = this.#googleModule.createGoogleOAuthClient({
        clientId: credential.clientId,
        clientSecret,
      });
      client.setCredentials({ refresh_token: credential.refreshToken });
      const response = await client.getAccessToken();
      const token = response?.token;
      if (typeof token !== "string" || !token || /\s/u.test(token)) {
        throw new Error("Google did not return a usable access token.");
      }
      return token;
    } catch (error) {
      throw classifyGoogleOAuthError(error, [
        clientSecret,
        credential.refreshToken,
      ]);
    }
  }

  async #authoriseAccount(google: typeof GoogleConnectorModule) {
    if (this.#pendingAuthorisation) {
      throw new Error("Finish or cancel the active Google sign-in first.");
    }
    const activeClientId = this.#clientId;
    const activeClientSecret = this.#clientSecret;
    if (!activeClientSecret) {
      throw new Error(GOOGLE_OAUTH_ERROR_MESSAGES.missingClientSecret);
    }
    this.#pendingAuthorisation = true;
    const state = base64Url(randomBytes(32));
    let settle: (value: {
      readonly displayIdentity: string;
      readonly providerPrincipalId: string;
    }) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const completed = new Promise<{
      readonly displayIdentity: string;
      readonly providerPrincipalId: string;
    }>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    completed.catch(() => undefined);
    let verifier = "";
    const receiver = await startLoopbackOAuthReceiver({
      formatError: (error) =>
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Return to Teyrin and try the connection again.",
      host: "127.0.0.1",
      isExpectedTerminalState: (candidate) => candidate === state,
      onStateMismatch: () =>
        fail(new Error("Google authorisation state did not match.")),
      onCallback: async (input) => {
        try {
          if (input.state !== state || !input.code) {
            throw new Error("Google authorisation state did not match.");
          }
          const client = google.createGoogleOAuthClient({
            clientId: activeClientId,
            ...(activeClientSecret ? { clientSecret: activeClientSecret } : {}),
            redirectUri: receiver.redirectUri,
          });
          const { tokens } = await client.getToken({
            code: input.code,
            codeVerifier: verifier,
            redirect_uri: receiver.redirectUri,
          });
          if (!tokens.refresh_token) {
            throw new GoogleMissingRefreshTokenError();
          }
          if (!tokens.id_token || !tokens.access_token) {
            throw new Error("Google did not return the approved credential.");
          }
          // Google may omit `scope` from an otherwise valid token response.
          // In that case verify the access token with Google and use the exact
          // returned scope set rather than assuming every requested scope was
          // granted.
          const grantedScopeValue =
            tokens.scope ??
            (await client.getTokenInfo(tokens.access_token)).scopes.join(" ");
          const grantedScopes = approvedGrantedScopes(grantedScopeValue);
          const ticket = await client.verifyIdToken({
            audience: activeClientId,
            idToken: tokens.id_token,
          });
          const payload = ticket.getPayload();
          if (!payload?.sub || !payload.email) {
            throw new Error("Google identity response is incomplete.");
          }
          const connectionId = google.googleConnectionId(payload.sub);
          await this.#accountBroker.storeGoogleRefreshCredential({
            clientId: activeClientId,
            connectionId,
            grantedScopes,
            refreshToken: tokens.refresh_token,
          });
          this.#lastAuthorisedConnectionId = connectionId;
          settle({
            displayIdentity: payload.email,
            providerPrincipalId: payload.sub,
          });
        } catch (error) {
          const safeError = classifyGoogleOAuthError(error, [
            activeClientSecret,
            input.code,
            verifier,
          ]);
          fail(safeError);
          // The loopback receiver owns the browser result. Re-throwing the
          // classified message ensures it renders failure rather than the
          // previous false “Teyrin is connected” success page.
          throw safeError;
        }
      },
      onTerminal: () =>
        fail(new Error(GOOGLE_OAUTH_ERROR_MESSAGES.accessDenied)),
      path: OAUTH_CALLBACK_PATH,
      port: 0,
    });
    this.#cancelAuthorisation = () => {
      fail(new Error("Google authorisation was cancelled."));
      receiver.close();
    };
    const timer = setTimeout(
      () => fail(new Error("Google authorisation timed out.")),
      OAUTH_TIMEOUT_MS,
    );
    try {
      const client = google.createGoogleOAuthClient({
        clientId: activeClientId,
        ...(activeClientSecret ? { clientSecret: activeClientSecret } : {}),
        redirectUri: receiver.redirectUri,
      });
      const challenge = await client.generateCodeVerifierAsync();
      verifier = challenge.codeVerifier;
      if (!challenge.codeChallenge) {
        throw new Error("Google PKCE challenge could not be created.");
      }
      // Unify Gmail, Calendar, and Drive under one Google Workspace OAuth
      // connection flow. Write scopes are requested alongside read scopes;
      // Google lets the owner untick individual permissions, and every write
      // still requires explicit one-click approval in Teyrin.
      const scopes = getUnifiedGoogleWorkspaceScopes(google);
      const authorisationUrl = google.createGoogleAuthorisationUrl({
        client,
        codeChallenge: challenge.codeChallenge,
        scopes,
        state,
      });
      await this.#openExternal(authorisationUrl);
      return await completed;
    } finally {
      clearTimeout(timer);
      receiver.close();
      this.#cancelAuthorisation = undefined;
      this.#pendingAuthorisation = false;
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Google runtime is closed.");
  }
}

/**
 * Classifies a Google OAuth failure into an actionable, plain-English error
 * after strictly scrubbing any tokens, secrets, codes, or raw response bodies.
 */
export function classifyGoogleOAuthError(
  error: unknown,
  knownSecrets: readonly (string | undefined)[] = [],
): Error {
  if (error instanceof GoogleMissingRefreshTokenError) {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.missingRefreshToken);
  }
  if (
    error instanceof Error &&
    PRESERVED_INTERNAL_GOOGLE_MESSAGES.has(error.message)
  ) {
    return new Error(error.message);
  }

  const extracted = extractScrubbedGoogleOAuthDetails(error, knownSecrets);
  const combinedText =
    `${extracted.errorCode ?? ""} ${extracted.description}`.toLowerCase();

  if (
    extracted.errorCode === "missing_refresh_token" ||
    /\bmissing[_\s]+refresh[_\s]+token\b|did not return a refresh token/iu.test(
      combinedText,
    )
  ) {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.missingRefreshToken);
  }
  if (
    extracted.errorCode === "invalid_client" ||
    /client_secret\s+is\s+missing|missing\s+client_secret/iu.test(combinedText)
  ) {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.invalidClient);
  }
  if (
    extracted.errorCode === "access_denied" ||
    extracted.errorCode === "org_internal" ||
    extracted.errorCode === "admin_policy_enforced"
  ) {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.accessDenied);
  }
  if (extracted.errorCode === "redirect_uri_mismatch") {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.redirectUriMismatch);
  }
  if (
    extracted.errorCode === "invalid_grant" ||
    /token has been expired or revoked/iu.test(combinedText)
  ) {
    return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.invalidGrant);
  }
  if (
    extracted.errorCode &&
    ALLOWLISTED_GOOGLE_OAUTH_ERROR_CODES.has(extracted.errorCode)
  ) {
    return new Error(
      `Google sign-in failed (${extracted.errorCode}). Return to Teyrin and try again.`,
    );
  }
  return new Error(GOOGLE_OAUTH_ERROR_MESSAGES.generic);
}

/** Safe display preview of a public Google Client ID (never a secret). */
export function formatGoogleClientIdPreview(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 36) return trimmed;
  return `${trimmed.slice(0, 12)}…${trimmed.slice(-26)}`;
}

function extractScrubbedGoogleOAuthDetails(
  error: unknown,
  knownSecrets: readonly (string | undefined)[],
): { readonly description: string; readonly errorCode?: string } {
  const candidates: string[] = [];
  let rawCode: string | undefined;

  if (isRecord(error)) {
    if (typeof error["code"] === "string") {
      rawCode = error["code"].trim().toLowerCase();
    }
    const response = error["response"];
    if (isRecord(response)) {
      const data = response["data"];
      if (isRecord(data)) {
        if (typeof data["error"] === "string") {
          rawCode = data["error"].trim().toLowerCase();
        }
        if (typeof data["error_description"] === "string") {
          candidates.push(data["error_description"]);
        }
      } else if (typeof data === "string") {
        candidates.push(data);
      }
    }
    const data = error["data"];
    if (isRecord(data)) {
      if (typeof data["error"] === "string" && !rawCode) {
        rawCode = data["error"].trim().toLowerCase();
      }
      if (typeof data["error_description"] === "string") {
        candidates.push(data["error_description"]);
      }
    }
    if (typeof error["message"] === "string") {
      candidates.push(error["message"]);
    }
  } else if (typeof error === "string") {
    candidates.push(error);
  }

  const scrubbedParts = candidates.map((part) =>
    scrubGoogleSecrets(part, knownSecrets),
  );
  const description = scrubbedParts.join(" ");
  let errorCode =
    rawCode &&
    (ALLOWLISTED_GOOGLE_OAUTH_ERROR_CODES.has(rawCode) ||
      rawCode === "missing_refresh_token")
      ? rawCode
      : undefined;

  if (!errorCode) {
    const lowered = description.toLowerCase();
    for (const allowed of ALLOWLISTED_GOOGLE_OAUTH_ERROR_CODES) {
      if (new RegExp(`\\b${allowed}\\b`, "u").test(lowered)) {
        errorCode = allowed;
        break;
      }
    }
  }

  return {
    description,
    ...(errorCode ? { errorCode } : {}),
  };
}

function scrubGoogleSecrets(
  text: string,
  knownSecrets: readonly (string | undefined)[],
): string {
  let result = text;
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      result = result.split(secret).join("[redacted]");
    }
  }
  return result
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, "Bearer [redacted]")
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{8,}\b/gu, "[redacted]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/gu, "[redacted]")
    .replace(/\b1\/\/[0-9A-Za-z_-]{10,}\b/gu, "[redacted]")
    .replace(/\b4\/[0-9A-Za-z_-]{10,}\b/gu, "[redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
      "[redacted]",
    )
    .replace(
      /\b(client_secret|refresh_token|access_token|id_token|code_verifier|code)=([^&\s"']+)/giu,
      "$1=[redacted]",
    );
}

async function loadElectronSafeStorageEncryption(): Promise<GoogleOAuthEncryption> {
  const electron = await import("electron");
  const storage = electron.safeStorage as SafeStorage | undefined;
  return {
    available: () => Boolean(storage?.isEncryptionAvailable?.()),
    decrypt: (encrypted: Buffer) => {
      if (!storage) {
        throw new Error("Secure storage is unavailable.");
      }
      return storage.decryptString(encrypted);
    },
    encrypt: (plaintext: string) => {
      if (!storage) {
        throw new Error("Secure storage is unavailable.");
      }
      return storage.encryptString(plaintext);
    },
  };
}

async function createGoogleKeyProvider(
  path: string,
  encryption: GoogleOAuthEncryption,
) {
  let key: Buffer;
  try {
    key = Buffer.from(encryption.decrypt(await readFile(path)), "base64");
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    key = randomBytes(32);
    await mkdir(dirname(path), { recursive: true });
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, encryption.encrypt(key.toString("base64")), {
      mode: 0o600,
    });
    await rename(temporaryPath, path);
  }
  if (key.byteLength !== 32) throw new Error("Google state key is invalid.");
  return {
    getProfileKey: () => ({
      key: new Uint8Array(key),
      keyId: "google-desktop-v1",
    }),
  };
}

function assertConsentedGoogleScopes(
  grantedScopes: readonly string[],
  requestedScopes: readonly string[],
): void {
  if (
    requestedScopes.length === 0 ||
    requestedScopes.some((scope) => !GOOGLE_APPROVED_SCOPES.has(scope))
  ) {
    throw new TypeError("Google OAuth scope is not approved.");
  }
  const granted = new Set(grantedScopes);
  if (requestedScopes.some((scope) => !granted.has(scope))) {
    throw new Error("Google access requires additional consent.");
  }
}

/**
 * Returns the deduplicated unified OAuth scope list covering Gmail, Calendar,
 * and Google Drive under a single Google Workspace sign-in flow.
 */
export function getUnifiedGoogleWorkspaceScopes(
  google: Pick<
    typeof GoogleConnectorModule,
    "GOOGLE_SCOPES" | "GOOGLE_WRITE_SCOPES"
  >,
): readonly string[] {
  const scopes = [
    ...Object.values(google.GOOGLE_SCOPES),
    ...Object.values(google.GOOGLE_WRITE_SCOPES),
  ].flatMap((value) => value.split(/\s+/u).filter(Boolean));
  return [...new Set(scopes)];
}

export function approvedGrantedScopes(scopeValue: string): readonly string[] {
  const scopes = [...new Set(scopeValue.split(/\s+/u).filter(Boolean))].sort();
  const approvedServiceScopes = [
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/gmail.compose",
  ];
  const hasIdentity = scopes.some((scope) =>
    GOOGLE_IDENTITY_SCOPE_ALIASES.has(scope),
  );
  const filtered = scopes.filter(
    (scope) =>
      approvedServiceScopes.includes(scope) ||
      GOOGLE_IDENTITY_SCOPE_ALIASES.has(scope),
  );
  const hasApprovedService = filtered.some((scope) =>
    approvedServiceScopes.includes(scope),
  );
  if (!hasIdentity || !hasApprovedService) {
    throw new Error(
      "Google returned scopes outside Teyrin's approved Workspace policy.",
    );
  }
  return filtered;
}

function assertGoogleClientId(value: string): string {
  const clientId = value.trim();
  if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/u.test(clientId)) {
    throw new TypeError("Google public client identifier is invalid.");
  }
  return clientId;
}

function normaliseOptionalGoogleClientSecret(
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

function safeIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,512}$/u.test(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function base64Url(value: Buffer): string {
  return value.toString("base64url");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertGoogleAccount(
  value: unknown,
): asserts value is AccountConnectionV2 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Google account state is invalid.");
  }
  const account = value as Record<string, unknown>;
  const principal = account["principal"];
  if (
    account["contractVersion"] !== CONNECTOR_FABRIC_V2_CONTRACT_VERSION ||
    account["provider"] !== "google" ||
    account["authMode"] !== "delegated_pkce" ||
    typeof account["id"] !== "string" ||
    !/^conn_google_[a-f0-9]{24}$/u.test(account["id"]) ||
    typeof account["displayIdentity"] !== "string" ||
    account["displayIdentity"].length > 240 ||
    !principal ||
    typeof principal !== "object" ||
    Array.isArray(principal) ||
    typeof (principal as Record<string, unknown>)["tenantId"] !== "string" ||
    typeof (principal as Record<string, unknown>)["userId"] !== "string"
  ) {
    throw new TypeError("Google account state is invalid.");
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}
