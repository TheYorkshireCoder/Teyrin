import { safeStorage, shell } from "electron";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  getDesktopCloudConnectorTokenAuthority,
  type CloudConnectorTokenAuthorityV1,
} from "./cloud-connector-token-vault.js";
import type { CloudConnectorOAuthBundleV1 } from "./cloud-connector-promotion.js";
import {
  DEFAULT_MICROSOFT_TENANT_MODE,
  isConsumersOnlyMicrosoftTenant,
  normalizeMicrosoftTenantId,
  resolveMicrosoftDesktopConfiguration,
  resolveMicrosoftSignInTenant,
  supportsPersonalMicrosoftAccounts,
  type MicrosoftTenantModeV1,
} from "./connector-auth.js";
import {
  createCloudAwareMicrosoftFetch,
  extractMicrosoftTenantIdFromTokenEndpoint,
} from "./microsoft-cloud-token-broker.js";
import type {
  MicrosoftConfigurationInput,
  MicrosoftDesktopState,
  MicrosoftEvidenceOpenResultView,
  MicrosoftEvidenceResultView,
  MicrosoftEvidenceView,
  MicrosoftOAuthConfigStatusView,
  MicrosoftSyncSummaryView,
} from "./microsoft-ipc.js";
import type { MicrosoftEvidenceWorkspace } from "@teyrin/microsoft-evidence" with {
  "resolution-mode": "import",
};
import { createDesktopMicrosoftSecretBroker } from "./microsoft-secret-broker.js";
import {
  readMicrosoftState,
  requireMicrosoftStateEncryption,
  writeMicrosoftState,
  type MicrosoftRuntimeState,
  type StoredMicrosoftConnection,
} from "./microsoft-state.js";
import { startMicrosoftOAuthCallbackReceiver } from "./microsoft-oauth-callback-policy.js";
import type { CanonicalScopeV2 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  FetchImplementation,
  MicrosoftConnector,
  MicrosoftLiveClientV1,
  SecretBroker,
} from "@teyrin/microsoft-connector" with {
  "resolution-mode": "import",
};
import { writePrivateFile } from "./private-files.js";

const CALLBACK_HOST = "localhost";
const CALLBACK_PORT = 43_125;
const CALLBACK_PATH = "/oauth/callback";
interface PendingFlow {
  readonly close: () => void;
  readonly expiresAt: string;
  readonly timer: NodeJS.Timeout;
}

type MicrosoftLiveClientCtor = new (options: {
  readonly accessToken: (requestedScopes: readonly string[]) => Promise<string>;
  readonly fetchImplementation?: FetchImplementation;
}) => MicrosoftLiveClientV1;

export class MicrosoftDesktopRuntime {
  readonly #cloudTokenAuthority: CloudConnectorTokenAuthorityV1;
  readonly #connector: Awaited<ReturnType<typeof createConnector>>["connector"];
  readonly #evidence: MicrosoftEvidenceWorkspace;
  readonly #liveClientCtor: MicrosoftLiveClientCtor;
  readonly #liveClients = new Map<string, MicrosoftLiveClientV1>();
  readonly #scope: CanonicalScopeV2;
  readonly #secretBroker: SecretBroker;
  readonly #secretDirectory: string;
  readonly #secretBinding?: string;
  readonly #statePath: string;
  #closed = false;
  #configuration?: MicrosoftConfigurationInput;
  #localState?: { close(): void };
  #pending?: PendingFlow;

  private constructor(
    connector: Awaited<ReturnType<typeof createConnector>>["connector"],
    secretBroker: SecretBroker,
    liveClientCtor: MicrosoftLiveClientCtor,
    evidence: MicrosoftEvidenceWorkspace,
    statePath: string,
    state: MicrosoftRuntimeState,
    scope: CanonicalScopeV2,
    secretDirectory: string,
    cloudTokenAuthority: CloudConnectorTokenAuthorityV1,
    secretBinding?: string,
    localState?: { close(): void },
  ) {
    this.#connector = connector;
    this.#secretBroker = secretBroker;
    this.#liveClientCtor = liveClientCtor;
    this.#evidence = evidence;
    this.#statePath = statePath;
    this.#scope = scope;
    this.#secretDirectory = secretDirectory;
    this.#cloudTokenAuthority = cloudTokenAuthority;
    this.#secretBinding = secretBinding;
    this.#configuration = state.configuration;
    this.#localState = localState;
  }

  static async create(
    userDataDirectory: string,
    scope: CanonicalScopeV2,
    cloudTokenAuthority: CloudConnectorTokenAuthorityV1 = getDesktopCloudConnectorTokenAuthority(),
  ): Promise<MicrosoftDesktopRuntime> {
    requireMicrosoftStateEncryption(safeStorage);
    const secureDirectory =
      scope.workspaceId === "founder_workspace"
        ? join(userDataDirectory, "secure")
        : join(userDataDirectory, "secure", "workspaces", scope.workspaceId);
    const statePath = join(secureDirectory, "microsoft-state.enc");
    const state = await readMicrosoftState(statePath, safeStorage, scope);
    const { connector, liveClientCtor, secretBroker } = await createConnector(
      userDataDirectory,
      state.connections,
      scope,
      cloudTokenAuthority,
    );
    const { MicrosoftEvidenceWorkspace } =
      await import("@teyrin/microsoft-evidence");
    const { MicrosoftEvidenceLocalStateRepository } =
      await import("@teyrin/microsoft-evidence");
    const { LocalStateStore } = await import("@teyrin/local-state");
    const localState = new LocalStateStore({
      databasePath: join(secureDirectory, "microsoft-evidence.sqlite"),
      keyProvider: await createLocalStateKeyProvider(
        join(secureDirectory, "microsoft-evidence-key.enc"),
      ),
      profileId: "founder-alpha",
    });
    const evidenceRepository = new MicrosoftEvidenceLocalStateRepository({
      scope,
      store: localState,
    });
    const evidence = new MicrosoftEvidenceWorkspace({
      connector,
      ...(state.evidence ? { initialState: state.evidence } : {}),
      localState: evidenceRepository,
      scope,
    });
    const secretDirectory =
      scope.workspaceId === "founder_workspace"
        ? join(userDataDirectory, "secure", "microsoft")
        : join(
            userDataDirectory,
            "secure",
            "workspaces",
            scope.workspaceId,
            "microsoft",
          );
    const secretBinding =
      scope.workspaceId === "founder_workspace"
        ? undefined
        : `${scope.tenantId}:${scope.userId}:${scope.workspaceId}`;
    const runtime = new MicrosoftDesktopRuntime(
      connector,
      secretBroker,
      liveClientCtor,
      evidence,
      statePath,
      state,
      scope,
      secretDirectory,
      cloudTokenAuthority,
      secretBinding,
      localState,
    );
    return runtime;
  }

  /**
   * Main-process-only helper for explicit Phase B cloud connector promotion.
   * Issues a fresh Microsoft access token and reads the latest stored OAuth
   * refresh bundle from OS-encrypted storage. Never exposed to the renderer.
   */
  async exportCloudConnectorCredential(): Promise<
    | {
        readonly displayName: string;
        readonly oauthBundle: {
          readonly accessToken: string;
          readonly clientId?: string;
          readonly expiresAt?: string;
          readonly refreshToken?: string;
          readonly scope?: string;
          readonly tokenEndpoint?: string;
        };
      }
    | undefined
  > {
    if (this.#closed) return undefined;
    const connection = this.#connector
      .listConnections(this.#scope)
      .find(
        (candidate) =>
          candidate.status === "connected" &&
          this.#connector.health(this.#scope, candidate.id).status ===
            "connected",
      );
    if (!connection) return undefined;

    const readStoredMeta = async (): Promise<
      | {
          readonly clientId: string;
          readonly grantedScopes: readonly string[];
          readonly refreshToken: string;
          readonly tenantId: string;
        }
      | undefined
    > => {
      try {
        if (!safeStorage.isEncryptionAvailable()) return undefined;
        const raw = await readFile(
          join(this.#secretDirectory, `${connection.id}.credential.json`),
          "utf8",
        );
        const envelope = JSON.parse(raw) as unknown;
        if (
          !isRecord(envelope) ||
          envelope["version"] !== 1 ||
          envelope["algorithm"] !== "os-secure-storage" ||
          typeof envelope["ciphertext"] !== "string"
        ) {
          return undefined;
        }
        const payload = JSON.parse(
          safeStorage.decryptString(
            Buffer.from(envelope["ciphertext"], "base64"),
          ),
        ) as unknown;
        if (
          !isRecord(payload) ||
          typeof payload["clientId"] !== "string" ||
          typeof payload["tenantId"] !== "string" ||
          typeof payload["refreshToken"] !== "string" ||
          !Array.isArray(payload["grantedScopes"]) ||
          !payload["grantedScopes"].every((s) => typeof s === "string")
        ) {
          return undefined;
        }
        if (
          this.#secretBinding !== undefined &&
          payload["binding"] !== this.#secretBinding
        ) {
          return undefined;
        }
        return {
          clientId: payload["clientId"],
          grantedScopes: payload["grantedScopes"] as readonly string[],
          refreshToken: payload["refreshToken"],
          tenantId: payload["tenantId"],
        };
      } catch {
        return undefined;
      }
    };

    const initialMeta = await readStoredMeta();
    const requestedScopes =
      initialMeta && initialMeta.grantedScopes.length > 0
        ? initialMeta.grantedScopes.filter((s) => s !== "offline_access")
        : ["User.Read"];
    const minted = await this.#secretBroker.issueMicrosoftAccessToken({
      connectionId: connection.id,
      requestedScopes:
        requestedScopes.length > 0 ? requestedScopes : ["User.Read"],
    });
    // Re-read after token minting so if Entra ID rotated the refresh token we
    // promote the newest valid refresh token to the Single-Authority Cloud Vault.
    const latestMeta = (await readStoredMeta()) ?? initialMeta;
    const identity = connection.userPrincipalName || connection.displayName;
    return {
      displayName: identity ? `Microsoft 365 (${identity})` : "Microsoft 365",
      oauthBundle: {
        accessToken: minted.accessToken,
        ...(latestMeta?.clientId ? { clientId: latestMeta.clientId } : {}),
        ...(minted.expiresAt ? { expiresAt: minted.expiresAt } : {}),
        ...(latestMeta?.refreshToken
          ? { refreshToken: latestMeta.refreshToken }
          : {}),
        ...(latestMeta?.grantedScopes.length
          ? { scope: latestMeta.grantedScopes.join(" ") }
          : {}),
        ...(latestMeta?.tenantId
          ? {
              tokenEndpoint: `https://login.microsoftonline.com/${latestMeta.tenantId}/oauth2/v2.0/token`,
            }
          : {}),
      },
    };
  }

  /**
   * Main-process-only helper for Finding 4 `/demote` handback.
   * Writes the latest rotated refresh token returned by Teyrin Cloud straight
   * back into OS `safeStorage` BEFORE the promoted flag is cleared so Desktop
   * continues refreshing locally without forcing re-sign-in.
   */
  async importHandedBackOAuthBundle(
    oauthBundle: CloudConnectorOAuthBundleV1,
  ): Promise<boolean> {
    if (this.#closed) return false;
    const nextRefreshToken = oauthBundle.refreshToken?.trim();
    if (!nextRefreshToken) return false;
    const connection = this.#connector
      .listConnections(this.#scope)
      .find(
        (candidate) =>
          candidate.status === "connected" ||
          candidate.status === "needs_reauthorisation",
      );
    if (!connection) return false;
    const existingMeta = await this.#readStoredCredentialMeta(connection.id);
    const clientId =
      oauthBundle.clientId?.trim() || existingMeta?.clientId || "";
    const tenantId =
      extractMicrosoftTenantIdFromTokenEndpoint(oauthBundle.tokenEndpoint) ||
      existingMeta?.tenantId ||
      "";
    const parsedScopes = oauthBundle.scope
      ? oauthBundle.scope
          .split(/\s+/u)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const grantedScopes =
      existingMeta && existingMeta.grantedScopes.length > 0
        ? existingMeta.grantedScopes
        : parsedScopes.length > 0
          ? parsedScopes
          : ["User.Read"];
    if (!clientId || !tenantId) return false;
    await this.#secretBroker.storeMicrosoftRefreshCredential({
      clientId,
      connectionId: connection.id,
      grantedScopes,
      refreshToken: nextRefreshToken,
      tenantId,
    });
    this.#cloudTokenAuthority.invalidate("microsoft_365");
    return true;
  }

  async #readStoredCredentialMeta(connectionId: string): Promise<
    | {
        readonly clientId: string;
        readonly grantedScopes: readonly string[];
        readonly refreshToken: string;
        readonly tenantId: string;
      }
    | undefined
  > {
    try {
      if (!safeStorage.isEncryptionAvailable()) return undefined;
      const raw = await readFile(
        join(this.#secretDirectory, `${connectionId}.credential.json`),
        "utf8",
      );
      const envelope = JSON.parse(raw) as unknown;
      if (
        !isRecord(envelope) ||
        envelope["version"] !== 1 ||
        envelope["algorithm"] !== "os-secure-storage" ||
        typeof envelope["ciphertext"] !== "string"
      ) {
        return undefined;
      }
      const payload = JSON.parse(
        safeStorage.decryptString(
          Buffer.from(envelope["ciphertext"], "base64"),
        ),
      ) as unknown;
      if (
        !isRecord(payload) ||
        typeof payload["clientId"] !== "string" ||
        typeof payload["tenantId"] !== "string" ||
        typeof payload["refreshToken"] !== "string" ||
        !Array.isArray(payload["grantedScopes"]) ||
        !payload["grantedScopes"].every((s) => typeof s === "string")
      ) {
        return undefined;
      }
      if (
        this.#secretBinding !== undefined &&
        payload["binding"] !== this.#secretBinding
      ) {
        return undefined;
      }
      return {
        clientId: payload["clientId"],
        grantedScopes: payload["grantedScopes"] as readonly string[],
        refreshToken: payload["refreshToken"],
        tenantId: payload["tenantId"],
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The connected and healthy Microsoft 365 account the chat tools act for,
   * with its live Graph client. Tokens stay in the secret broker and are minted
   * per call inside the main process.
   */
  liveAccount():
    | {
        readonly accountId: string;
        readonly client: MicrosoftLiveClientV1;
        readonly displayIdentity: string;
      }
    | undefined {
    if (this.#closed) return undefined;
    const connection = this.#connector
      .listConnections(this.#scope)
      .find(
        (candidate) =>
          candidate.status === "connected" &&
          this.#connector.health(this.#scope, candidate.id).status ===
            "connected",
      );
    if (!connection) return undefined;
    let client = this.#liveClients.get(connection.id);
    if (!client) {
      const connectionId = connection.id;
      const secretBroker = this.#secretBroker;
      client = new this.#liveClientCtor({
        accessToken: async (requestedScopes) =>
          (
            await secretBroker.issueMicrosoftAccessToken({
              connectionId,
              requestedScopes,
            })
          ).accessToken,
        fetchImplementation: createCloudAwareMicrosoftFetch(
          this.#cloudTokenAuthority,
          undefined,
          connectionId,
        ),
      });
      this.#liveClients.set(connection.id, client);
    }
    return {
      accountId: connection.id,
      client,
      displayIdentity: connection.userPrincipalName || connection.displayName,
    };
  }

  getState(): MicrosoftDesktopState {
    const effectiveConfig = this.#effectiveConfiguration();
    return {
      authorisationPending: Boolean(this.#pending),
      configured: Boolean(effectiveConfig),
      connections: this.#connector
        .listConnections(this.#scope)
        .map((connection) => ({
          capabilities: connection.capabilities,
          displayName: connection.displayName,
          health: this.#connector.health(this.#scope, connection.id),
          id: connection.id,
          status: connection.status,
          userPrincipalName: connection.userPrincipalName,
        })),
    };
  }

  /**
   * Returns safe, non-secret status of Microsoft 365 OAuth app registration.
   * Never returns the full raw clientId or any token/secret to the renderer.
   */
  oauthStatus(): MicrosoftOAuthConfigStatusView {
    const active = this.#effectiveConfiguration();
    if (active) {
      return {
        clientIdHint: formatMicrosoftClientIdHint(active.clientId),
        configured: true,
        source: active.source,
        tenantId: active.tenantId,
      };
    }
    return {
      configured: false,
      source: "none",
    };
  }

  /**
   * Whether the active Microsoft OAuth configuration allows signing in with
   * personal Outlook / Hotmail accounts (`common` or `consumers` tenant mode).
   */
  supportsPersonalAccounts(): boolean {
    const active = this.#effectiveConfiguration();
    return active ? supportsPersonalMicrosoftAccounts(active.tenantId) : false;
  }

  async saveOAuthConfig(
    input: MicrosoftConfigurationInput,
  ): Promise<MicrosoftOAuthConfigStatusView> {
    await this.configure(input);
    return this.oauthStatus();
  }

  async clearOAuthConfig(): Promise<MicrosoftOAuthConfigStatusView> {
    if (this.#connector.listConnections(this.#scope).length > 0) {
      throw new Error(
        "Disconnect Microsoft before clearing its app registration.",
      );
    }
    this.#configuration = undefined;
    await this.#persist();
    return this.oauthStatus();
  }

  async configure(
    input: MicrosoftConfigurationInput,
  ): Promise<MicrosoftDesktopState> {
    if (this.#connector.listConnections(this.#scope).length > 0) {
      throw new Error(
        "Disconnect Microsoft before changing its app registration.",
      );
    }
    const clientId = input.clientId.trim();
    const rawTenantId = input.tenantId.trim();
    const normalizedTenantId = rawTenantId
      ? normalizeMicrosoftTenantId(rawTenantId)
      : DEFAULT_MICROSOFT_TENANT_MODE;
    if (!uuid(clientId) || !normalizedTenantId) {
      throw new TypeError(
        "Microsoft Client ID must be a UUID and Tenant ID must be a UUID or 'common' / 'organizations' / 'consumers'.",
      );
    }
    this.#configuration = {
      clientId,
      tenantId: normalizedTenantId,
    };
    await this.#persist();
    return this.getState();
  }

  #effectiveConfiguration() {
    return resolveMicrosoftDesktopConfiguration(this.#configuration);
  }

  /**
   * Shared tail for every browser sign-in flow: arm the loopback callback
   * receiver, begin the authorisation, pin the per-flow `state` the callback
   * must echo back, arm the 10-minute expiry and open the browser. Both
   * `connect` and `enableSharePoint` go through this so the state check and the
   * cleanup-on-failure path exist exactly once (see F13 in
   * `docs/audit-remediation/status.md`).
   */
  async #startAuthorisationFlow(input: {
    readonly flow: "connect" | "enable_sharepoint";
    readonly begin: (redirectUri: string) => {
      readonly authorisationUrl: string;
      readonly expiresAt: string;
      readonly flowId: string;
    };
    readonly onCallback: (
      callback: { readonly code: string; readonly state: string },
      flowId: string,
    ) => Promise<void>;
  }): Promise<{ expiresAt: string; status: "browser_opened" }> {
    let flowId = "";
    let expectedState = "";
    const receiver = await startMicrosoftOAuthCallbackReceiver({
      flow: input.flow,
      host: CALLBACK_HOST,
      isExpectedTerminalState: (state) => sameOAuthState(state, expectedState),
      onCallback: async ({ code, state }) => {
        try {
          await input.onCallback({ code, state }, flowId);
        } catch (error) {
          if (connectorErrorCode(error) !== "invalid_callback") {
            queueMicrotask(() => this.#closePending());
          }
          throw error;
        }
      },
      onTerminal: () => queueMicrotask(() => this.#closePending()),
      path: CALLBACK_PATH,
      port: CALLBACK_PORT,
    });
    let flow;
    try {
      flow = input.begin(receiver.redirectUri);
    } catch (error) {
      receiver.close();
      throw error;
    }
    flowId = flow.flowId;
    expectedState =
      new URL(flow.authorisationUrl).searchParams.get("state") ?? "";
    const timer = setTimeout(() => this.#closePending(), 10 * 60 * 1_000);
    timer.unref();
    this.#pending = { close: receiver.close, expiresAt: flow.expiresAt, timer };
    try {
      await shell.openExternal(flow.authorisationUrl);
    } catch (error) {
      this.#closePending();
      throw error;
    }
    return { expiresAt: flow.expiresAt, status: "browser_opened" };
  }

  async connect(options?: {
    readonly tenantMode?: MicrosoftTenantModeV1;
  }): Promise<{ expiresAt: string; status: "browser_opened" }> {
    const activeConfig = this.#effectiveConfiguration();
    if (!activeConfig) throw new Error("Microsoft is not configured.");
    if (this.#pending)
      throw new Error("Microsoft authorisation is already pending.");
    const effectiveTenantId = resolveMicrosoftSignInTenant(
      activeConfig.tenantId,
      options?.tenantMode,
    );
    const { CONNECTOR_CONTRACT_VERSION: contractsVersion } =
      await import("@teyrin/contracts");
    return this.#startAuthorisationFlow({
      flow: "connect",
      begin: (redirectUri) => {
        return this.#connector.beginAuthorisation({
          capabilities: ["identity", "mail", "files"],
          clientId: activeConfig.clientId,
          contractVersion: contractsVersion,
          redirectUri,
          scope: this.#scope,
          tenantId: effectiveTenantId,
        });
      },
      onCallback: async ({ code, state }, flowId) => {
        const { CONNECTOR_CONTRACT_VERSION } =
          await import("@teyrin/contracts");
        let connection;
        try {
          connection = await this.#connector.completeAuthorisation({
            code,
            contractVersion: CONNECTOR_CONTRACT_VERSION,
            flowId,
            state,
          });
        } catch (error) {
          if (connectorErrorCode(error) !== "invalid_callback") {
            queueMicrotask(() => this.#closePending());
          }
          throw error;
        }
        try {
          await this.#persist();
        } catch (error) {
          await this.#connector.revoke(this.#scope, connection.id);
          this.#connector.removeRevokedConnection(this.#scope, connection.id);
          queueMicrotask(() => this.#closePending());
          throw error;
        }
      },
    });
  }

  async enableSharePoint(
    connectionId: string,
  ): Promise<{ expiresAt: string; status: "browser_opened" }> {
    const activeConfig = this.#effectiveConfiguration();
    if (!activeConfig) throw new Error("Microsoft is not configured.");
    if (this.#pending)
      throw new Error("Microsoft authorisation is already pending.");
    const connection = this.#connector.connection(this.#scope, connectionId);
    if (connection.status !== "connected") {
      throw new Error("Microsoft connection is not active.");
    }
    if (
      isConsumersOnlyMicrosoftTenant(activeConfig.tenantId) ||
      isConsumersOnlyMicrosoftTenant(connection.externalTenantId)
    ) {
      throw new Error(
        "SharePoint is only available for Microsoft work or school accounts, not personal Outlook/Hotmail accounts.",
      );
    }
    if (connection.capabilities.includes("sites")) {
      throw new Error("SharePoint access is already enabled.");
    }
    const { CONNECTOR_CONTRACT_VERSION: contractsVersion } =
      await import("@teyrin/contracts");
    return this.#startAuthorisationFlow({
      flow: "enable_sharepoint",
      begin: (redirectUri) => {
        return this.#connector.beginCapabilityUpgrade({
          capabilities: ["sites"],
          clientId: activeConfig.clientId,
          connectionId,
          contractVersion: contractsVersion,
          redirectUri,
          scope: this.#scope,
          tenantId: activeConfig.tenantId,
        });
      },
      onCallback: async ({ code, state }, flowId) => {
        const { CONNECTOR_CONTRACT_VERSION } =
          await import("@teyrin/contracts");
        await this.#connector.completeAuthorisation(
          {
            code,
            contractVersion: CONNECTOR_CONTRACT_VERSION,
            flowId,
            state,
          },
          { persistConnection: async () => this.#persist() },
        );
      },
    });
  }

  /** What another of the owner's computers needs to use this account. */
  accountForOtherComputers():
    | {
        readonly capabilities: readonly string[];
        readonly connectionId: string;
        readonly displayIdentity: string;
        readonly scopes: readonly string[];
        readonly tenantId: string;
        readonly userId: string;
      }
    | undefined {
    if (this.#closed) return undefined;
    const connection = this.#connector
      .listConnections(this.#scope)
      .find((candidate) => candidate.status === "connected");
    return connection
      ? {
          capabilities: connection.capabilities,
          connectionId: connection.id,
          displayIdentity:
            connection.userPrincipalName || connection.displayName,
          scopes: connection.grantedScopes,
          tenantId: connection.externalTenantId,
          userId: connection.externalUserId,
        }
      : undefined;
  }

  /** Connects an account that is signed in on another computer. */
  async connectFromOtherComputer(input: {
    readonly accessToken: string;
    readonly capabilities: readonly string[];
    readonly scopes: readonly string[];
    readonly tenantId: string;
    readonly userId: string;
  }): Promise<string> {
    const connection = await this.#connector.connectIssuedSession({
      accessToken: input.accessToken,
      capabilities: input.capabilities as Parameters<
        MicrosoftConnector["connectIssuedSession"]
      >[0]["capabilities"],
      externalTenantId: input.tenantId,
      externalUserId: input.userId,
      grantedScopes: input.scopes,
      scope: this.#scope,
    });
    await this.#persist();
    return connection.id;
  }

  async disconnect(connectionId: string): Promise<MicrosoftDesktopState> {
    this.#liveClients.delete(connectionId);
    await this.#evidence.removeConnection(connectionId);
    await this.#connector.revoke(this.#scope, connectionId);
    this.#connector.removeRevokedConnection(this.#scope, connectionId);
    await this.#persist();
    return this.getState();
  }

  getEvidence(connectionId: string): MicrosoftEvidenceView {
    this.#connector.connection(this.#scope, connectionId);
    return this.#evidence.view(connectionId);
  }

  async refreshEvidenceRoots(
    connectionId: string,
  ): Promise<MicrosoftEvidenceView> {
    this.#connector.connection(this.#scope, connectionId);
    return this.#evidence.refreshRoots(connectionId);
  }

  async searchSharePointSites(input: {
    readonly connectionId: string;
    readonly query: string;
  }) {
    this.#connector.connection(this.#scope, input.connectionId);
    return this.#evidence.searchSharePointSites(
      input.connectionId,
      input.query,
    );
  }

  async discoverSharePointDrives(input: {
    readonly connectionId: string;
    readonly siteProviderObjectId: string;
  }): Promise<MicrosoftEvidenceView> {
    this.#connector.connection(this.#scope, input.connectionId);
    return this.#evidence.discoverSharePointDrives(input);
  }

  async selectEvidenceRoot(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly selected: boolean;
  }): Promise<MicrosoftEvidenceView> {
    this.#connector.connection(this.#scope, input.connectionId);
    return this.#evidence.setRootSelected(input);
  }

  async syncEvidence(connectionId: string): Promise<MicrosoftSyncSummaryView> {
    this.#connector.connection(this.#scope, connectionId);
    return this.#evidence.sync(connectionId);
  }

  async searchEvidence(input: {
    readonly connectionId: string;
    readonly limit: number;
    readonly query: string;
  }): Promise<readonly MicrosoftEvidenceResultView[]> {
    this.#connector.connection(this.#scope, input.connectionId);
    return this.#evidence.search(input);
  }

  async searchFounderChatEvidence(
    query: string,
  ): Promise<readonly MicrosoftEvidenceResultView[]> {
    const results: MicrosoftEvidenceResultView[] = [];
    for (const connection of this.getState().connections) {
      if (connection.status !== "connected") continue;
      results.push(
        ...(await this.searchEvidence({
          connectionId: connection.id,
          limit: 5,
          query,
        })),
      );
    }
    return results.slice(0, 5);
  }

  async revalidateFounderChatCitation(input: {
    readonly checksum: string;
    readonly displayLocator: string;
    readonly sourceId: string;
    readonly versionId: string;
  }): Promise<MicrosoftEvidenceResultView | undefined> {
    return this.#evidence.revalidateCitation(input);
  }

  async openEvidenceSource(input: {
    readonly connectionId: string;
    readonly sourceId: string;
  }): Promise<MicrosoftEvidenceOpenResultView> {
    this.#connector.connection(this.#scope, input.connectionId);
    const url = this.#evidence.sourceDeepLink(input);
    await shell.openExternal(url);
    return { status: "opened" };
  }

  close(): void {
    this.#closed = true;
    this.#liveClients.clear();
    this.#closePending();
    this.#localState?.close();
  }

  #closePending(): void {
    if (!this.#pending) return;
    clearTimeout(this.#pending.timer);
    this.#pending.close();
    this.#pending = undefined;
  }

  async #persist(): Promise<void> {
    await writeMicrosoftState(
      this.#statePath,
      {
        ...(this.#configuration ? { configuration: this.#configuration } : {}),
        connections: this.#connector.listConnections(
          this.#scope,
        ) as readonly StoredMicrosoftConnection[],
        version: 1,
      },
      safeStorage,
      this.#scope,
    );
  }
}

async function createLocalStateKeyProvider(path: string) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Secure storage is unavailable for local state.");
  }
  let key: Buffer;
  try {
    const encoded = safeStorage.decryptString(await readFile(path));
    key = encoded ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    key = randomBytes(32);
    await mkdir(dirname(path), { recursive: true });
    await writePrivateFile(
      path,
      safeStorage.encryptString(key.toString("base64")),
    );
  }
  if (key.byteLength !== 32)
    throw new Error("Stored local-state key is invalid.");
  return { getProfileKey: () => ({ key, keyId: "founder-alpha-v1" }) };
}

async function createConnector(
  userDataDirectory: string,
  initialConnections: readonly StoredMicrosoftConnection[],
  scope: CanonicalScopeV2,
  cloudTokenAuthority: CloudConnectorTokenAuthorityV1,
) {
  const { MicrosoftConnector, MicrosoftLiveClientV1 } =
    await import("@teyrin/microsoft-connector");
  const secretBroker = await createDesktopMicrosoftSecretBroker(
    userDataDirectory,
    scope,
    cloudTokenAuthority,
  );
  return {
    connector: new MicrosoftConnector({
      fetchImplementation: createCloudAwareMicrosoftFetch(cloudTokenAuthority),
      initialConnections,
      secretBroker,
    }),
    liveClientCtor: MicrosoftLiveClientV1,
    secretBroker,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function connectorErrorCode(value: unknown): string | undefined {
  return isRecord(value) && typeof value.code === "string"
    ? value.code
    : undefined;
}

function sameOAuthState(left: string, right: string): boolean {
  if (!left || !right) return false;
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

function formatMicrosoftClientIdHint(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 12) return `${trimmed.slice(0, 4)}…`;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

function uuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}
