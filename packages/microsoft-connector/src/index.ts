import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  CONNECTOR_CONTRACT_VERSION,
  assertMicrosoftAuthorisationRequest,
  assertMicrosoftCapabilityUpgradeRequest,
  type ConnectorConnection,
  type ConnectorHealth,
  type ConnectorSyncCursor,
  type ConnectorSyncPage,
  type MicrosoftAuthorisationCallback,
  type MicrosoftAuthorisationFlow,
  type MicrosoftAuthorisationRequest,
  type MicrosoftCapabilityUpgradeRequest,
  type MicrosoftReadCapability,
  type MicrosoftRootDescriptor,
  type MicrosoftSharePointSiteDescriptor,
  type MicrosoftSourceRecord,
  type PermissionSnapshot,
  type WorkspaceScope,
} from "@teyrin/contracts";

const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GRAPH_PREFIX = "/v1.0/";
const MAX_ATTEMPTS = 3;
const MAX_EVIDENCE_TEXT_LENGTH = 16 * 1_024;
const MAX_PAGE_SIZE = 50;
const MAX_PROVIDER_RESPONSE_BYTES = 5 * 1_024 * 1_024;
const MAX_PROVIDER_STRING_LENGTH = 64 * 1_024;
const MAX_TITLE_LENGTH = 512;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1_024;
const FLOW_LIFETIME_MS = 10 * 60 * 1_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const CAPABILITY_SCOPES: Record<MicrosoftReadCapability, readonly string[]> = {
  files: ["Files.Read"],
  identity: ["openid", "profile", "offline_access", "User.Read"],
  mail: ["Mail.Read"],
  sites: ["Sites.Read.All"],
};

export interface SecretBroker {
  issueMicrosoftAccessToken(input: {
    readonly connectionId: string;
    readonly requestedScopes: readonly string[];
  }): Promise<{ readonly accessToken: string; readonly expiresAt: string }>;
  revokeMicrosoftCredential(connectionId: string): Promise<void>;
  replaceMicrosoftRefreshCredential(
    input: {
      readonly clientId: string;
      readonly connectionId: string;
      readonly grantedScopes: readonly string[];
      readonly refreshToken: string;
      readonly tenantId: string;
    },
    persistPublicState: () => Promise<void>,
  ): Promise<void>;
  storeMicrosoftRefreshCredential(input: {
    readonly clientId: string;
    readonly connectionId: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
    readonly tenantId: string;
  }): Promise<void>;
}

export type FetchImplementation = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface MicrosoftConnectorOptions {
  readonly fetchImplementation?: FetchImplementation;
  readonly initialConnections?: readonly ConnectorConnection[];
  readonly now?: () => Date;
  readonly requestTimeoutMs?: number;
  readonly secretBroker: SecretBroker;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

interface AuthorisationSession {
  readonly codeVerifier: string;
  readonly connectionId?: string;
  readonly expiresAt: string;
  readonly mode: "connect" | "upgrade";
  readonly request: MicrosoftAuthorisationRequest;
  readonly requestedScopes: readonly string[];
  readonly state: string;
}

interface TokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
  readonly token_type: string;
}

interface GraphPage {
  readonly "@odata.deltaLink"?: string;
  readonly "@odata.nextLink"?: string;
  readonly value: readonly Record<string, unknown>[];
}

export class MicrosoftConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "access_denied"
      | "configuration"
      | "consent_required"
      | "invalid_callback"
      | "invalid_provider_response"
      | "rate_limited"
      | "scope_mismatch"
      | "token_revoked",
    readonly retryAt?: string,
  ) {
    super(message);
    this.name = "MicrosoftConnectorError";
  }
}

export class MicrosoftConnector {
  readonly #connections = new Map<string, ConnectorConnection>();
  readonly #fetch: FetchImplementation;
  readonly #flows = new Map<string, AuthorisationSession>();
  readonly #health = new Map<string, ConnectorHealth>();
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #secretBroker: SecretBroker;
  readonly #sleep: (milliseconds: number) => Promise<void>;

  constructor(options: MicrosoftConnectorOptions) {
    this.#secretBroker = options.secretBroker;
    this.#fetch =
      options.fetchImplementation ??
      ((input, init) => fetch(input, { ...init, redirect: "manual" }));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = validTimeout(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.#sleep =
      options.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
    for (const connection of options.initialConnections ?? []) {
      assertRestoredConnection(connection);
      if (this.#connections.has(connection.id)) {
        throw new MicrosoftConnectorError(
          "Microsoft connection state contains a duplicate identifier.",
          "configuration",
        );
      }
      this.#connections.set(connection.id, connection);
      this.#setHealth(connection.id, {
        ...(connection.status === "connected"
          ? {}
          : { errorCode: "token_revoked" as const }),
        status: connection.status,
      });
    }
  }

  beginAuthorisation(
    request: MicrosoftAuthorisationRequest,
  ): MicrosoftAuthorisationFlow {
    assertMicrosoftAuthorisationRequest(request);
    return this.#beginAuthorisationFlow(request, "connect");
  }

  beginCapabilityUpgrade(
    request: MicrosoftCapabilityUpgradeRequest,
  ): MicrosoftAuthorisationFlow {
    assertMicrosoftCapabilityUpgradeRequest(request);
    const connection = this.#requireConnection(
      request.scope,
      request.connectionId,
    );
    if (connection.externalTenantId !== request.tenantId) {
      throw new MicrosoftConnectorError(
        "Microsoft capability upgrade tenant does not match the connection.",
        "scope_mismatch",
      );
    }
    const additions = request.capabilities.filter(
      (capability) => !connection.capabilities.includes(capability),
    );
    if (!additions.length) {
      throw new MicrosoftConnectorError(
        "Microsoft connection already has the requested capability.",
        "configuration",
      );
    }
    const combinedRequest: MicrosoftAuthorisationRequest = {
      ...request,
      capabilities: unique([
        ...connection.capabilities,
        ...request.capabilities,
      ]),
    };
    return this.#beginAuthorisationFlow(
      combinedRequest,
      "upgrade",
      request.connectionId,
    );
  }

  #beginAuthorisationFlow(
    request: MicrosoftAuthorisationRequest,
    mode: AuthorisationSession["mode"],
    connectionId?: string,
  ): MicrosoftAuthorisationFlow {
    const flowId = `oauth_${randomUUID()}`;
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const requestedScopes = scopesFor(request.capabilities);
    const expiresAt = new Date(
      this.#now().getTime() + FLOW_LIFETIME_MS,
    ).toISOString();
    this.#flows.set(flowId, {
      codeVerifier,
      ...(connectionId ? { connectionId } : {}),
      expiresAt,
      mode,
      request,
      requestedScopes,
      state,
    });
    const url = new URL(
      `https://login.microsoftonline.com/${request.tenantId}/oauth2/v2.0/authorize`,
    );
    url.search = new URLSearchParams({
      client_id: request.clientId,
      code_challenge: sha256(codeVerifier, "base64url"),
      code_challenge_method: "S256",
      redirect_uri: request.redirectUri,
      response_mode: "query",
      response_type: "code",
      scope: requestedScopes.join(" "),
      state,
    }).toString();
    return {
      authorisationUrl: url.toString(),
      expiresAt,
      flowId,
      requestedScopes,
    };
  }

  async completeAuthorisation(
    callback: MicrosoftAuthorisationCallback,
    options: {
      readonly persistConnection?: (
        connection: ConnectorConnection,
      ) => Promise<void>;
    } = {},
  ): Promise<ConnectorConnection> {
    if (
      callback.contractVersion !== CONNECTOR_CONTRACT_VERSION ||
      !callback.code ||
      !callback.flowId ||
      !callback.state
    ) {
      throw new MicrosoftConnectorError(
        "Microsoft callback is incomplete.",
        "invalid_callback",
      );
    }
    const session = this.#flows.get(callback.flowId);
    if (!session) {
      throw new MicrosoftConnectorError(
        "Microsoft callback is invalid or expired.",
        "invalid_callback",
      );
    }
    if (Date.parse(session.expiresAt) <= this.#now().getTime()) {
      this.#flows.delete(callback.flowId);
      throw new MicrosoftConnectorError(
        "Microsoft callback is invalid or expired.",
        "invalid_callback",
      );
    }
    if (!timingSafeEqual(callback.state, session.state)) {
      throw new MicrosoftConnectorError(
        "Microsoft callback state is invalid.",
        "invalid_callback",
      );
    }
    this.#flows.delete(callback.flowId);
    const token = await this.#exchangeCode(session, callback.code);
    const accessTokenScopes = token.scope.split(/\s+/).filter(Boolean).sort();
    const grantedScopes = unique([
      ...accessTokenScopes,
      ...(session.requestedScopes.includes("offline_access")
        ? ["offline_access"]
        : []),
    ]).sort();
    for (const requiredScope of session.requestedScopes) {
      if (
        !["offline_access", "openid", "profile"].includes(requiredScope) &&
        !accessTokenScopes.includes(requiredScope)
      ) {
        throw new MicrosoftConnectorError(
          "Microsoft consent did not grant every requested scope.",
          "consent_required",
        );
      }
    }
    const profile = await this.#providerRequest(
      `${GRAPH_ORIGIN}${GRAPH_PREFIX}me?$select=id,displayName,userPrincipalName`,
      token.access_token,
    );
    const externalUserId = requiredString(profile, "id");
    if (session.mode === "upgrade") {
      return this.#completeCapabilityUpgrade({
        externalUserId,
        grantedScopes,
        persistConnection: options.persistConnection,
        profile,
        session,
        token,
      });
    }
    const connectionId = `conn_ms_${randomUUID()}`;
    await this.#secretBroker.storeMicrosoftRefreshCredential({
      clientId: session.request.clientId,
      connectionId,
      grantedScopes,
      refreshToken: token.refresh_token,
      tenantId: session.request.tenantId,
    });
    const connection: ConnectorConnection = {
      capabilities: unique(session.request.capabilities),
      connectedAt: this.#now().toISOString(),
      displayName: requiredString(profile, "displayName"),
      externalTenantId: session.request.tenantId,
      externalUserId,
      grantedScopes,
      id: connectionId,
      provider: "microsoft",
      scope: session.request.scope,
      status: "connected",
      userPrincipalName: requiredString(profile, "userPrincipalName"),
    };
    this.#connections.set(connectionId, connection);
    this.#setHealth(connectionId, { status: "connected" });
    return connection;
  }

  /**
   * Uses a sign-in the owner made on another of their computers. Teyrin Cloud
   * holds the only copy that can renew it, so no credential is stored here.
   */
  async connectIssuedSession(input: {
    readonly accessToken: string;
    readonly capabilities: ConnectorConnection["capabilities"];
    readonly externalTenantId: string;
    readonly externalUserId: string;
    readonly grantedScopes: readonly string[];
    readonly scope: ConnectorConnection["scope"];
  }): Promise<ConnectorConnection> {
    const profile = await this.#providerRequest(
      `${GRAPH_ORIGIN}${GRAPH_PREFIX}me?$select=id,displayName,userPrincipalName`,
      input.accessToken,
    );
    if (requiredString(profile, "id") !== input.externalUserId) {
      throw new MicrosoftConnectorError(
        "This Microsoft sign-in is for a different account.",
        "scope_mismatch",
      );
    }
    const connection: ConnectorConnection = {
      capabilities: unique(input.capabilities),
      connectedAt: this.#now().toISOString(),
      displayName: boundedRequiredString(
        profile,
        "displayName",
        MAX_TITLE_LENGTH,
      ),
      externalTenantId: input.externalTenantId,
      externalUserId: input.externalUserId,
      grantedScopes: unique(input.grantedScopes).sort(),
      id: `conn_ms_${randomUUID()}`,
      provider: "microsoft",
      scope: input.scope,
      status: "connected",
      userPrincipalName: boundedRequiredString(
        profile,
        "userPrincipalName",
        MAX_TITLE_LENGTH,
      ),
    };
    assertRestoredConnection(connection);
    this.#connections.set(connection.id, connection);
    this.#setHealth(connection.id, { status: "connected" });
    return connection;
  }

  async #completeCapabilityUpgrade(input: {
    readonly externalUserId: string;
    readonly grantedScopes: readonly string[];
    readonly persistConnection?: (
      connection: ConnectorConnection,
    ) => Promise<void>;
    readonly profile: Record<string, unknown>;
    readonly session: AuthorisationSession;
    readonly token: TokenResponse;
  }): Promise<ConnectorConnection> {
    if (!input.session.connectionId || !input.persistConnection) {
      throw new MicrosoftConnectorError(
        "Microsoft capability upgrade persistence is unavailable.",
        "configuration",
      );
    }
    const previous = this.#requireConnection(
      input.session.request.scope,
      input.session.connectionId,
    );
    if (
      previous.externalTenantId !== input.session.request.tenantId ||
      previous.externalUserId !== input.externalUserId
    ) {
      throw new MicrosoftConnectorError(
        "Microsoft capability upgrade identity does not match the connection.",
        "scope_mismatch",
      );
    }
    const candidate: ConnectorConnection = {
      ...previous,
      capabilities: unique(input.session.request.capabilities),
      displayName: boundedRequiredString(
        input.profile,
        "displayName",
        MAX_TITLE_LENGTH,
      ),
      grantedScopes: input.grantedScopes,
      status: "connected",
      userPrincipalName: boundedRequiredString(
        input.profile,
        "userPrincipalName",
        MAX_TITLE_LENGTH,
      ),
    };
    const previousHealth = this.#health.get(previous.id);
    this.#connections.set(previous.id, candidate);
    try {
      await this.#secretBroker.replaceMicrosoftRefreshCredential(
        {
          clientId: input.session.request.clientId,
          connectionId: previous.id,
          grantedScopes: input.grantedScopes,
          refreshToken: input.token.refresh_token,
          tenantId: input.session.request.tenantId,
        },
        () => input.persistConnection!(candidate),
      );
    } catch (error) {
      this.#connections.set(previous.id, previous);
      if (previousHealth) this.#health.set(previous.id, previousHealth);
      else this.#health.delete(previous.id);
      throw error;
    }
    this.#setHealth(previous.id, { status: "connected" });
    return candidate;
  }

  connection(scope: WorkspaceScope, connectionId: string): ConnectorConnection {
    return this.#requireConnectionRecord(scope, connectionId);
  }

  listConnections(scope: WorkspaceScope): readonly ConnectorConnection[] {
    return [...this.#connections.values()]
      .filter((connection) => sameScope(connection.scope, scope))
      .sort((left, right) => left.connectedAt.localeCompare(right.connectedAt));
  }

  health(scope: WorkspaceScope, connectionId: string): ConnectorHealth {
    this.#requireConnectionRecord(scope, connectionId);
    return (
      this.#health.get(connectionId) ?? {
        checkedAt: this.#now().toISOString(),
        connectionId,
        status: "connected",
      }
    );
  }

  async revoke(scope: WorkspaceScope, connectionId: string): Promise<void> {
    const connection = this.#requireConnectionRecord(scope, connectionId);
    await this.#secretBroker.revokeMicrosoftCredential(connectionId);
    this.#connections.set(connectionId, { ...connection, status: "revoked" });
    this.#setHealth(connectionId, { status: "revoked" });
  }

  removeRevokedConnection(scope: WorkspaceScope, connectionId: string): void {
    const connection = this.#requireConnectionRecord(scope, connectionId);
    if (connection.status !== "revoked") {
      throw new MicrosoftConnectorError(
        "Microsoft connection must be revoked before removal.",
        "configuration",
      );
    }
    this.#connections.delete(connectionId);
    this.#health.delete(connectionId);
  }

  async listRoots(
    scope: WorkspaceScope,
    connectionId: string,
  ): Promise<readonly MicrosoftRootDescriptor[]> {
    const connection = this.#requireConnection(scope, connectionId);
    const roots: MicrosoftRootDescriptor[] = [];
    if (connection.capabilities.includes("mail")) {
      const inbox = await this.#graph(
        connection,
        "/me/mailFolders/inbox?$select=id,displayName",
      );
      roots.push({
        connectionId,
        kind: "microsoft_outlook",
        name: requiredString(inbox, "displayName"),
        providerObjectId: requiredString(inbox, "id"),
        scope,
      });
    }
    if (connection.capabilities.includes("files")) {
      const drive = await this.#graph(
        connection,
        "/me/drive?$select=id,name,webUrl",
      );
      roots.push({
        connectionId,
        ...(optionalMicrosoftDeepLink(drive.webUrl, "sharepoint")
          ? { deepLink: optionalMicrosoftDeepLink(drive.webUrl, "sharepoint") }
          : {}),
        kind: "microsoft_onedrive",
        name: requiredString(drive, "name"),
        providerObjectId: requiredString(drive, "id"),
        scope,
      });
    }
    return roots;
  }

  async searchSharePointSites(
    scope: WorkspaceScope,
    connectionId: string,
    query: string,
  ): Promise<readonly MicrosoftSharePointSiteDescriptor[]> {
    const connection = this.#requireCapability(scope, connectionId, "sites");
    const url = graphUrl("/sites", { search: boundedQuery(query) });
    const page = graphPage(await this.#graph(connection, url));
    return page.value.slice(0, MAX_PAGE_SIZE).map((site) => ({
      connectionId,
      ...(optionalMicrosoftDeepLink(site.webUrl, "sharepoint")
        ? { deepLink: optionalMicrosoftDeepLink(site.webUrl, "sharepoint") }
        : {}),
      name:
        boundedOptionalString(
          site.displayName,
          MAX_TITLE_LENGTH,
          "SharePoint site name",
        ) ??
        boundedOptionalString(
          site.name,
          MAX_TITLE_LENGTH,
          "SharePoint site name",
        ) ??
        "SharePoint site",
      providerObjectId: requiredString(site, "id"),
      scope,
    }));
  }

  async resolveSharePointSite(
    scope: WorkspaceScope,
    connectionId: string,
    siteUrl: string,
  ): Promise<MicrosoftSharePointSiteDescriptor> {
    const connection = this.#requireCapability(scope, connectionId, "sites");
    const { hostname, serverRelativePath } = parseSharePointSiteUrl(siteUrl);
    const site = await this.#graph(
      connection,
      graphUrl(`/sites/${hostname}:/${serverRelativePath}`, {
        $select: "id,name,displayName,webUrl",
      }),
    );
    const deepLink = optionalMicrosoftDeepLink(site.webUrl, "sharepoint");
    if (!deepLink || new URL(deepLink).hostname !== hostname) {
      throw new MicrosoftConnectorError(
        "Microsoft returned a SharePoint site outside the requested tenant.",
        "invalid_provider_response",
      );
    }
    return {
      connectionId,
      deepLink,
      name:
        boundedOptionalString(
          site.displayName,
          MAX_TITLE_LENGTH,
          "SharePoint site name",
        ) ??
        boundedOptionalString(
          site.name,
          MAX_TITLE_LENGTH,
          "SharePoint site name",
        ) ??
        "SharePoint site",
      providerObjectId: requiredString(site, "id"),
      scope,
    };
  }

  async listSharePointDrives(
    scope: WorkspaceScope,
    connectionId: string,
    siteProviderObjectId: string,
  ): Promise<readonly MicrosoftRootDescriptor[]> {
    const connection = this.#requireCapability(scope, connectionId, "sites");
    const siteId = boundedProviderIdentifier(siteProviderObjectId);
    const page = graphPage(
      await this.#graph(
        connection,
        graphUrl(`/sites/${encodeURIComponent(siteId)}/drives`, {
          $select: "id,name,webUrl,driveType",
          $top: String(MAX_PAGE_SIZE),
        }),
      ),
    );
    return page.value.map((drive) => ({
      connectionId,
      ...(optionalMicrosoftDeepLink(drive.webUrl, "sharepoint")
        ? { deepLink: optionalMicrosoftDeepLink(drive.webUrl, "sharepoint") }
        : {}),
      kind: "microsoft_sharepoint" as const,
      name: boundedRequiredString(drive, "name", MAX_TITLE_LENGTH),
      providerObjectId: requiredString(drive, "id"),
      providerParentObjectId: siteId,
      scope,
    }));
  }

  async searchMail(input: {
    readonly connectionId: string;
    readonly limit: number;
    readonly query: string;
    readonly rootProviderObjectId: string;
    readonly scope: WorkspaceScope;
  }): Promise<readonly MicrosoftSourceRecord[]> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "mail",
    );
    const limit = boundedLimit(input.limit);
    const url = graphUrl(
      `/me/mailFolders/${encodeURIComponent(input.rootProviderObjectId)}/messages`,
      {
        $search: `"${escapeSearch(input.query)}"`,
        $select:
          "id,conversationId,subject,bodyPreview,from,toRecipients,receivedDateTime,lastModifiedDateTime,hasAttachments,webLink,parentFolderId,changeKey",
        $top: String(limit),
      },
    );
    const page = graphPage(await this.#graph(connection, url));
    return page.value
      .slice(0, limit)
      .map((entry) =>
        mailRecord(connection, input.rootProviderObjectId, entry, this.#now()),
      );
  }

  async searchFiles(input: {
    readonly connectionId: string;
    readonly driveId: string;
    readonly limit: number;
    readonly query: string;
    readonly scope: WorkspaceScope;
  }): Promise<readonly MicrosoftSourceRecord[]> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "files",
    );
    const limit = boundedLimit(input.limit);
    const escaped = escapeODataLiteral(boundedQuery(input.query));
    const url = graphUrl(
      `/drives/${encodeURIComponent(input.driveId)}/root/search(q='${escaped}')`,
      {
        $select:
          "id,name,eTag,cTag,size,file,folder,parentReference,lastModifiedDateTime,createdDateTime,webUrl",
        $top: String(limit),
      },
    );
    const page = graphPage(await this.#graph(connection, url));
    const results: MicrosoftSourceRecord[] = [];
    for (const entry of page.value.slice(0, limit)) {
      if (!isRecord(entry.file)) continue;
      const permission = await this.#drivePermissionSnapshot(
        connection,
        input.driveId,
        requiredString(entry, "id"),
      );
      results.push(fileRecord(connection, input.driveId, entry, permission));
    }
    return results;
  }

  /**
   * Re-reads one provider object and its current permission under the owning
   * connection. This is intentionally exact and is used to revalidate a
   * persisted locator; it is not a second evidence catalogue.
   */
  async readSource(input: {
    readonly connectionId: string;
    readonly providerObjectId: string;
    readonly providerParentId?: string;
    readonly rootProviderObjectId: string;
    readonly scope: WorkspaceScope;
    readonly sourceType: MicrosoftSourceRecord["sourceType"];
  }): Promise<MicrosoftSourceRecord> {
    if (
      !input.providerObjectId ||
      input.providerObjectId.length > 2_048 ||
      hasControlCharacters(input.providerObjectId) ||
      !input.rootProviderObjectId ||
      input.rootProviderObjectId.length > 2_048 ||
      hasControlCharacters(input.rootProviderObjectId)
    ) {
      throw new TypeError("Microsoft source identity is invalid.");
    }
    if (input.sourceType === "file") {
      const connection = this.#requireCapability(
        input.scope,
        input.connectionId,
        "files",
      );
      const entry = await this.#graph(
        connection,
        graphUrl(
          `/drives/${encodeURIComponent(input.rootProviderObjectId)}/items/${encodeURIComponent(input.providerObjectId)}`,
          {
            $select:
              "id,name,eTag,cTag,size,file,folder,parentReference,lastModifiedDateTime,createdDateTime,webUrl",
          },
        ),
      );
      if (!isRecord(entry.file)) {
        throw new MicrosoftConnectorError(
          "Microsoft source is not a file.",
          "invalid_provider_response",
        );
      }
      const permission = await this.#drivePermissionSnapshot(
        connection,
        input.rootProviderObjectId,
        input.providerObjectId,
      );
      return fileRecord(
        connection,
        input.rootProviderObjectId,
        entry,
        permission,
      );
    }
    if (input.sourceType === "email") {
      const connection = this.#requireCapability(
        input.scope,
        input.connectionId,
        "mail",
      );
      const entry = await this.#graph(
        connection,
        graphUrl(`/me/messages/${encodeURIComponent(input.providerObjectId)}`, {
          $select:
            "id,conversationId,subject,bodyPreview,from,toRecipients,receivedDateTime,lastModifiedDateTime,hasAttachments,webLink,parentFolderId,changeKey",
        }),
      );
      return mailRecord(
        connection,
        input.rootProviderObjectId,
        entry,
        this.#now(),
      );
    }
    if (!input.providerParentId) {
      throw new TypeError("Microsoft attachment parent identity is required.");
    }
    const attachments = await this.listMessageAttachments({
      connectionId: input.connectionId,
      messageId: input.providerParentId,
      rootProviderObjectId: input.rootProviderObjectId,
      scope: input.scope,
    });
    const attachment = attachments.find(
      (candidate) => candidate.providerObjectId === input.providerObjectId,
    );
    if (!attachment) {
      throw new MicrosoftConnectorError(
        "Microsoft attachment is no longer available.",
        "invalid_provider_response",
      );
    }
    return attachment;
  }

  async listMessageAttachments(input: {
    readonly connectionId: string;
    readonly messageId: string;
    readonly rootProviderObjectId: string;
    readonly scope: WorkspaceScope;
  }): Promise<readonly MicrosoftSourceRecord[]> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "mail",
    );
    const page = graphPage(
      await this.#graph(
        connection,
        `/me/messages/${encodeURIComponent(input.messageId)}/attachments?$select=id,name,contentType,size,isInline,lastModifiedDateTime`,
      ),
    );
    return page.value
      .slice(0, MAX_PAGE_SIZE)
      .map((entry) =>
        attachmentRecord(
          connection,
          input.rootProviderObjectId,
          input.messageId,
          entry,
          this.#now(),
        ),
      );
  }

  async listFileVersions(input: {
    readonly connectionId: string;
    readonly driveId: string;
    readonly itemId: string;
    readonly scope: WorkspaceScope;
  }): Promise<readonly { id: string; lastModifiedAt?: string }[]> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "files",
    );
    const page = graphPage(
      await this.#graph(
        connection,
        `/drives/${encodeURIComponent(input.driveId)}/items/${encodeURIComponent(input.itemId)}/versions?$select=id,lastModifiedDateTime`,
      ),
    );
    return page.value.map((entry) => ({
      id: requiredString(entry, "id"),
      ...(optionalString(entry.lastModifiedDateTime)
        ? { lastModifiedAt: String(entry.lastModifiedDateTime) }
        : {}),
    }));
  }

  async syncMailPage(input: {
    readonly connectionId: string;
    readonly cursor?: ConnectorSyncCursor;
    readonly folderId: string;
    readonly scope: WorkspaceScope;
  }): Promise<ConnectorSyncPage> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "mail",
    );
    const initial = graphUrl(
      `/me/mailFolders/${encodeURIComponent(input.folderId)}/messages/delta`,
      {
        $select:
          "id,conversationId,subject,bodyPreview,from,toRecipients,receivedDateTime,lastModifiedDateTime,hasAttachments,webLink,parentFolderId,changeKey",
        $top: String(MAX_PAGE_SIZE),
      },
    );
    const cursorPath = new URL(initial).pathname;
    validateCursor(
      input.cursor,
      input.scope,
      input.connectionId,
      input.folderId,
      cursorPath,
      authenticatedUserCursorPath(cursorPath, connection.externalUserId),
    );
    const page = graphPage(
      await this.#graph(connection, input.cursor?.cursor ?? initial),
    );
    return syncPage(
      connection,
      input.scope,
      input.folderId,
      page,
      (entry) => mailRecord(connection, input.folderId, entry, this.#now()),
      this.#now(),
      cursorPath,
      authenticatedUserCursorPath(cursorPath, connection.externalUserId),
    );
  }

  async syncDrivePage(input: {
    readonly connectionId: string;
    readonly cursor?: ConnectorSyncCursor;
    readonly driveId: string;
    readonly scope: WorkspaceScope;
  }): Promise<ConnectorSyncPage> {
    const connection = this.#requireCapability(
      input.scope,
      input.connectionId,
      "files",
    );
    const initial = graphUrl(
      `/drives/${encodeURIComponent(input.driveId)}/root/delta`,
      {
        $select:
          "id,name,eTag,cTag,size,file,folder,parentReference,lastModifiedDateTime,createdDateTime,webUrl,deleted",
        $top: String(MAX_PAGE_SIZE),
      },
    );
    const cursorPath = new URL(initial).pathname;
    validateCursor(
      input.cursor,
      input.scope,
      input.connectionId,
      input.driveId,
      cursorPath,
    );
    const page = graphPage(
      await this.#graph(connection, input.cursor?.cursor ?? initial),
    );
    const permissionByItem = new Map<string, PermissionSnapshot>();
    for (const entry of page.value) {
      if (isDeleted(entry) || !isRecord(entry.file)) continue;
      const itemId = requiredString(entry, "id");
      permissionByItem.set(
        itemId,
        await this.#drivePermissionSnapshot(connection, input.driveId, itemId),
      );
    }
    // Delta feeds include folders. They are not retrievable document evidence,
    // so never project them into records requiring a file permission snapshot.
    // Keep deleted entries: their tombstones must still remove prior evidence.
    const evidencePage: GraphPage = {
      ...page,
      value: page.value.filter(
        (entry) => isDeleted(entry) || isRecord(entry.file),
      ),
    };
    return syncPage(
      connection,
      input.scope,
      input.driveId,
      evidencePage,
      (entry) =>
        fileRecord(
          connection,
          input.driveId,
          entry,
          permissionByItem.get(requiredString(entry, "id"))!,
        ),
      this.#now(),
      cursorPath,
    );
  }

  async #exchangeCode(
    session: AuthorisationSession,
    code: string,
  ): Promise<TokenResponse> {
    const value = await this.#withRequestDeadline(async (signal) => {
      const response = await this.#fetch(
        `https://login.microsoftonline.com/${session.request.tenantId}/oauth2/v2.0/token`,
        {
          body: new URLSearchParams({
            client_id: session.request.clientId,
            code,
            code_verifier: session.codeVerifier,
            grant_type: "authorization_code",
            redirect_uri: session.request.redirectUri,
            scope: session.requestedScopes.join(" "),
          }).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          method: "POST",
          redirect: "manual",
          signal,
        },
      );
      if (!response.ok) {
        throw new MicrosoftConnectorError(
          "Microsoft token exchange failed.",
          response.status === 400 ? "consent_required" : "access_denied",
        );
      }
      return boundedJson(response, MAX_TOKEN_RESPONSE_BYTES, signal);
    });
    if (
      !isRecord(value) ||
      !optionalString(value.access_token) ||
      !optionalString(value.refresh_token) ||
      !optionalString(value.scope) ||
      typeof value.expires_in !== "number" ||
      value.token_type !== "Bearer"
    ) {
      throw new MicrosoftConnectorError(
        "Microsoft token response is invalid.",
        "invalid_provider_response",
      );
    }
    return value as unknown as TokenResponse;
  }

  async #drivePermissionSnapshot(
    connection: ConnectorConnection,
    driveId: string,
    itemId: string,
  ): Promise<PermissionSnapshot> {
    const page = graphPage(
      await this.#graph(
        connection,
        `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/permissions`,
      ),
    );
    const lineage = [
      `delegated-user:${connection.externalUserId}`,
      ...page.value.map(
        (permission) => `permission:${requiredString(permission, "id")}`,
      ),
    ];
    return {
      allowedUserIds: [connection.scope.userId],
      capturedAt: this.#now().toISOString(),
      connectionId: connection.id,
      externalTenantId: connection.externalTenantId,
      lineage,
      status: "active",
    };
  }

  async #graph(
    connection: ConnectorConnection,
    relativeOrAbsoluteUrl: string,
  ): Promise<Record<string, unknown>> {
    const url = validateGraphUrl(relativeOrAbsoluteUrl);
    let access: { accessToken: string; expiresAt: string };
    try {
      access = await this.#secretBroker.issueMicrosoftAccessToken({
        connectionId: connection.id,
        requestedScopes: connection.grantedScopes,
      });
    } catch {
      this.#markNeedsReauthorisation(connection, "token_revoked");
      throw new MicrosoftConnectorError(
        "Microsoft connection needs reauthorisation.",
        "token_revoked",
      );
    }
    return this.#providerRequest(url, access.accessToken, connection);
  }

  async #providerRequest(
    url: string,
    accessToken: string,
    connection?: ConnectorConnection,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const { response, value } = await this.#withRequestDeadline(
        async (signal) => {
          const response = await this.#fetch(url, {
            headers: {
              authorization: `Bearer ${accessToken}`,
              prefer: 'outlook.body-content-type="text"',
            },
            method: "GET",
            redirect: "manual",
            signal,
          });
          return {
            response,
            value: response.ok
              ? await boundedJson(response, MAX_PROVIDER_RESPONSE_BYTES, signal)
              : undefined,
          };
        },
      );
      const requestId = response.headers.get("request-id") ?? undefined;
      if (response.ok) {
        if (!isRecord(value)) {
          throw new MicrosoftConnectorError(
            "Microsoft Graph returned an invalid response.",
            "invalid_provider_response",
          );
        }
        if (connection) {
          this.#setHealth(connection.id, {
            providerRequestId: requestId,
            status: "connected",
          });
        }
        return value;
      }
      if (response.status === 401 && connection) {
        this.#markNeedsReauthorisation(connection, "token_revoked", requestId);
        throw new MicrosoftConnectorError(
          "Microsoft connection needs reauthorisation.",
          "token_revoked",
        );
      }
      if (response.status === 403) {
        if (connection)
          this.#setHealth(connection.id, {
            errorCode: "access_denied",
            providerRequestId: requestId,
            status: "degraded",
          });
        throw new MicrosoftConnectorError(
          "Microsoft denied access to the requested source.",
          "access_denied",
        );
      }
      if ((response.status === 429 || response.status === 503) && connection) {
        const delaySeconds = retryAfterSeconds(
          response.headers.get("retry-after"),
        );
        const retryAt = new Date(
          this.#now().getTime() + delaySeconds * 1_000,
        ).toISOString();
        this.#setHealth(connection.id, {
          errorCode: "rate_limited",
          providerRequestId: requestId,
          retryAt,
          status: "rate_limited",
        });
        if (attempt < MAX_ATTEMPTS) {
          await this.#sleep(delaySeconds * 1_000);
          continue;
        }
        throw new MicrosoftConnectorError(
          "Microsoft Graph is rate limited.",
          "rate_limited",
          retryAt,
        );
      }
      throw new MicrosoftConnectorError(
        "Microsoft Graph request failed.",
        "invalid_provider_response",
      );
    }
    throw new MicrosoftConnectorError(
      "Microsoft Graph request failed.",
      "invalid_provider_response",
    );
  }

  async #withRequestDeadline<T>(
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    try {
      return await operation(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new MicrosoftConnectorError(
          "Microsoft request timed out.",
          "invalid_provider_response",
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  #requireCapability(
    scope: WorkspaceScope,
    connectionId: string,
    capability: MicrosoftReadCapability,
  ): ConnectorConnection {
    const connection = this.#requireConnection(scope, connectionId);
    if (!connection.capabilities.includes(capability)) {
      throw new MicrosoftConnectorError(
        "Microsoft connection lacks the required consent.",
        "consent_required",
      );
    }
    return connection;
  }

  #requireConnection(
    scope: WorkspaceScope,
    connectionId: string,
  ): ConnectorConnection {
    const connection = this.#requireConnectionRecord(scope, connectionId);
    if (connection.status !== "connected") {
      throw new MicrosoftConnectorError(
        "Microsoft connection is not active.",
        connection.status === "revoked" ? "access_denied" : "token_revoked",
      );
    }
    return connection;
  }

  #requireConnectionRecord(
    scope: WorkspaceScope,
    connectionId: string,
  ): ConnectorConnection {
    const connection = this.#connections.get(connectionId);
    if (!connection || !sameScope(connection.scope, scope)) {
      throw new MicrosoftConnectorError(
        "Microsoft connection is not available in this scope.",
        "scope_mismatch",
      );
    }
    return connection;
  }

  #markNeedsReauthorisation(
    connection: ConnectorConnection,
    errorCode: "token_revoked",
    providerRequestId?: string,
  ): void {
    this.#connections.set(connection.id, {
      ...connection,
      status: "needs_reauthorisation",
    });
    this.#setHealth(connection.id, {
      errorCode,
      providerRequestId,
      status: "needs_reauthorisation",
    });
  }

  #setHealth(
    connectionId: string,
    input: Omit<ConnectorHealth, "checkedAt" | "connectionId">,
  ): void {
    this.#health.set(connectionId, {
      checkedAt: this.#now().toISOString(),
      connectionId,
      ...input,
    });
  }
}

function scopesFor(capabilities: readonly MicrosoftReadCapability[]): string[] {
  const requested: readonly MicrosoftReadCapability[] = [
    "identity",
    ...capabilities,
  ];
  return unique(requested.flatMap((entry) => CAPABILITY_SCOPES[entry])).sort();
}

function syncPage(
  connection: ConnectorConnection,
  scope: WorkspaceScope,
  rootProviderObjectId: string,
  page: GraphPage,
  mapRecord: (entry: Record<string, unknown>) => MicrosoftSourceRecord,
  now: Date,
  cursorPath: string,
  alternateCursorPath?: string,
): ConnectorSyncPage {
  const continuation = page["@odata.nextLink"] ?? page["@odata.deltaLink"];
  if (!continuation) {
    throw new MicrosoftConnectorError(
      "Microsoft delta response has no continuation cursor.",
      "invalid_provider_response",
    );
  }
  const cursor = validateRootCursorUrl(
    continuation,
    cursorPath,
    alternateCursorPath,
  );
  const latest = new Map<string, Record<string, unknown>>();
  for (const entry of page.value)
    latest.set(requiredString(entry, "id"), entry);
  const deletedProviderObjectIds = [...latest.values()]
    .filter(isDeleted)
    .map((entry) => requiredString(entry, "id"));
  return {
    changes: [...latest.values()]
      .filter((entry) => !isDeleted(entry))
      .map(mapRecord),
    cursor: {
      connectionId: connection.id,
      cursor,
      rootProviderObjectId,
      scope,
      updatedAt: now.toISOString(),
    },
    deletedProviderObjectIds,
    hasMore: Boolean(page["@odata.nextLink"]),
  };
}

function mailRecord(
  connection: ConnectorConnection,
  rootProviderObjectId: string,
  entry: Record<string, unknown>,
  now: Date,
): MicrosoftSourceRecord {
  const id = requiredString(entry, "id");
  if (requiredString(entry, "parentFolderId") !== rootProviderObjectId) {
    throw new MicrosoftConnectorError(
      "Microsoft mail response escaped its selected folder.",
      "invalid_provider_response",
    );
  }
  const content =
    boundedOptionalString(
      entry.bodyPreview,
      MAX_EVIDENCE_TEXT_LENGTH,
      "mail preview",
    ) ?? "";
  const subject =
    boundedOptionalString(entry.subject, MAX_TITLE_LENGTH, "mail subject") ??
    "(No subject)";
  const version =
    optionalString(entry.changeKey) ??
    optionalString(entry.lastModifiedDateTime) ??
    "1";
  return {
    checksum: sha256(`${id}:${version}:${content}`),
    classification: "confidential",
    connectionId: connection.id,
    content,
    ...(optionalMicrosoftDeepLink(entry.webLink, "outlook")
      ? { deepLink: optionalMicrosoftDeepLink(entry.webLink, "outlook") }
      : {}),
    mimeType: "message/rfc822",
    ...(optionalString(entry.lastModifiedDateTime)
      ? { modifiedAt: String(entry.lastModifiedDateTime) }
      : {}),
    permissionSnapshot: delegatedPermission(connection, now),
    providerObjectId: id,
    ...(optionalString(entry.parentFolderId)
      ? { providerParentId: String(entry.parentFolderId) }
      : {}),
    ...(optionalString(entry.receivedDateTime)
      ? { receivedAt: String(entry.receivedDateTime) }
      : {}),
    relativePath: `messages/${safeLocator(id)}`,
    rootProviderObjectId,
    sourceType: "email",
    structuredContent: {
      conversationId: optionalString(entry.conversationId) ?? "",
      hasAttachments: entry.hasAttachments === true,
      subject,
    },
    title: subject,
    version,
  };
}

function fileRecord(
  connection: ConnectorConnection,
  driveId: string,
  entry: Record<string, unknown>,
  permissionSnapshot: PermissionSnapshot,
): MicrosoftSourceRecord {
  const id = requiredString(entry, "id");
  const name = boundedRequiredString(entry, "name", MAX_TITLE_LENGTH);
  if (
    !isRecord(entry.parentReference) ||
    requiredString(entry.parentReference, "driveId") !== driveId
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft file response escaped its selected drive.",
      "invalid_provider_response",
    );
  }
  const file = isRecord(entry.file) ? entry.file : {};
  const version =
    optionalString(entry.eTag) ?? optionalString(entry.cTag) ?? "1";
  const metadata = JSON.stringify({ id, name, size: entry.size ?? 0, version });
  return {
    checksum: sha256(metadata),
    classification: "confidential",
    connectionId: connection.id,
    content: name,
    ...(optionalString(entry.createdDateTime)
      ? { createdAt: String(entry.createdDateTime) }
      : {}),
    ...(optionalMicrosoftDeepLink(entry.webUrl, "sharepoint")
      ? { deepLink: optionalMicrosoftDeepLink(entry.webUrl, "sharepoint") }
      : {}),
    ...(optionalString(entry.eTag) ? { etag: String(entry.eTag) } : {}),
    mimeType: optionalString(file.mimeType) ?? "application/octet-stream",
    ...(optionalString(entry.lastModifiedDateTime)
      ? { modifiedAt: String(entry.lastModifiedDateTime) }
      : {}),
    permissionSnapshot,
    providerObjectId: id,
    ...(isRecord(entry.parentReference) &&
    optionalString(entry.parentReference.id)
      ? { providerParentId: String(entry.parentReference.id) }
      : {}),
    relativePath: `items/${safeLocator(id)}/${safeLocator(name)}`,
    rootProviderObjectId: driveId,
    sourceType: "file",
    structuredContent: {
      size: typeof entry.size === "number" ? entry.size : 0,
    },
    title: name,
    version,
  };
}

function attachmentRecord(
  connection: ConnectorConnection,
  rootProviderObjectId: string,
  messageId: string,
  entry: Record<string, unknown>,
  now: Date,
): MicrosoftSourceRecord {
  const id = requiredString(entry, "id");
  const name =
    boundedOptionalString(entry.name, MAX_TITLE_LENGTH, "attachment name") ??
    "Attachment";
  const metadata = JSON.stringify({
    id,
    messageId,
    name,
    size: entry.size ?? 0,
  });
  return {
    checksum: sha256(metadata),
    classification: "confidential",
    connectionId: connection.id,
    content: name,
    mimeType: optionalString(entry.contentType) ?? "application/octet-stream",
    ...(optionalString(entry.lastModifiedDateTime)
      ? { modifiedAt: String(entry.lastModifiedDateTime) }
      : {}),
    permissionSnapshot: delegatedPermission(connection, now),
    providerObjectId: id,
    providerParentId: messageId,
    relativePath: `messages/${safeLocator(messageId)}/attachments/${safeLocator(id)}`,
    rootProviderObjectId,
    sourceType: "attachment",
    structuredContent: {
      isInline: entry.isInline === true,
      size: typeof entry.size === "number" ? entry.size : 0,
    },
    title: name,
    version: optionalString(entry.lastModifiedDateTime) ?? "1",
  };
}

function delegatedPermission(
  connection: ConnectorConnection,
  now: Date,
): PermissionSnapshot {
  return {
    allowedUserIds: [connection.scope.userId],
    capturedAt: now.toISOString(),
    connectionId: connection.id,
    externalTenantId: connection.externalTenantId,
    lineage: [`delegated-user:${connection.externalUserId}`],
    status: "active",
  };
}

function validateCursor(
  cursor: ConnectorSyncCursor | undefined,
  scope: WorkspaceScope,
  connectionId: string,
  rootProviderObjectId: string,
  cursorPath: string,
  alternateCursorPath?: string,
): void {
  if (!cursor) return;
  if (
    cursor.connectionId !== connectionId ||
    cursor.rootProviderObjectId !== rootProviderObjectId ||
    !sameScope(cursor.scope, scope)
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft sync cursor is outside this connection scope.",
      "scope_mismatch",
    );
  }
  validateRootCursorUrl(cursor.cursor, cursorPath, alternateCursorPath);
}

function validateRootCursorUrl(
  value: string,
  expectedPath: string,
  alternateCursorPath?: string,
): string {
  const cursor = validateGraphUrl(value);
  // Microsoft Graph route segments are case-insensitive and its delta service
  // can normalise `mailFolders` to `mailfolders` or use OData keyed-resource
  // form (`mailFolders('id')`) for the same root. Canonicalise only those
  // route spellings. The selected folder/drive identifier remains exact.
  const canonicalCursorPath = canonicalGraphPath(new URL(cursor).pathname);
  const allowedPaths = [expectedPath, alternateCursorPath]
    .filter((path): path is string => Boolean(path))
    .map(canonicalGraphPath);
  if (
    !allowedPaths.includes(canonicalCursorPath) &&
    !isSelectedDriveRootCursor(canonicalCursorPath, allowedPaths)
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft sync cursor escaped its selected source root.",
      "invalid_provider_response",
    );
  }
  return cursor;
}

function isSelectedDriveRootCursor(
  canonicalCursorPath: string,
  allowedPaths: readonly string[],
): boolean {
  return allowedPaths.some((path) => {
    const driveRoot = /^v1\.0\/drives\/([^/]+)\/root\/delta$/.exec(path);
    if (!driveRoot) return false;
    const escapedDriveId = escapeRegExp(driveRoot[1]!);
    return new RegExp(
      `^v1\\.0/drives/${escapedDriveId}/items/[^/]+/delta$`,
    ).test(canonicalCursorPath);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function authenticatedUserCursorPath(
  expectedPath: string,
  externalUserId: string,
): string {
  return expectedPath.replace(
    "/v1.0/me/",
    `/v1.0/users/${encodeURIComponent(externalUserId)}/`,
  );
}

function canonicalGraphPath(value: string): string {
  const segments = value
    .split("/")
    .filter(Boolean)
    .flatMap((segment) => {
      const keyedResource = /^([A-Za-z]+)\('([^']+)'\)$/.exec(segment);
      return keyedResource
        ? [
            keyedResource[1]!.toLowerCase(),
            canonicalPathIdentifier(keyedResource[2]!),
          ]
        : [canonicalPathIdentifier(segment)];
    });

  return segments
    .map((segment, index) =>
      isGraphRouteSegment(segment, index)
        ? canonicalGraphOperation(segment)
        : segment,
    )
    .join("/");
}

function canonicalGraphOperation(value: string): string {
  return value.toLowerCase() === "microsoft.graph.delta"
    ? "delta"
    : value.toLowerCase();
}

function canonicalPathIdentifier(value: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(value));
  } catch {
    throw new MicrosoftConnectorError(
      "Microsoft sync cursor contains invalid path encoding.",
      "invalid_provider_response",
    );
  }
}

function isGraphRouteSegment(segment: string, index: number): boolean {
  return (
    (index === 0 && segment.toLowerCase() === "v1.0") ||
    [
      "me",
      "mailfolders",
      "messages",
      "delta",
      "microsoft.graph.delta",
      "drives",
      "root",
    ].includes(segment.toLowerCase())
  );
}

export function validateGraphUrl(relativeOrAbsoluteUrl: string): string {
  const url = relativeOrAbsoluteUrl.startsWith("/")
    ? new URL(
        `${GRAPH_PREFIX}${relativeOrAbsoluteUrl.replace(/^\//, "")}`,
        GRAPH_ORIGIN,
      )
    : new URL(relativeOrAbsoluteUrl);
  if (
    url.protocol !== "https:" ||
    url.origin !== GRAPH_ORIGIN ||
    !(url.pathname === "/v1.0" || url.pathname.startsWith(GRAPH_PREFIX)) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft Graph URL is outside the approved endpoint.",
      "configuration",
    );
  }
  return url.toString();
}

function graphUrl(path: string, query: Record<string, string>): string {
  const url = new URL(
    `${GRAPH_ORIGIN}${GRAPH_PREFIX}${path.replace(/^\//, "")}`,
  );
  url.search = new URLSearchParams(query).toString();
  return url.toString();
}

function graphPage(value: Record<string, unknown>): GraphPage {
  if (
    !Array.isArray(value.value) ||
    value.value.length > MAX_PAGE_SIZE ||
    !value.value.every(isRecord)
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft Graph page is invalid.",
      "invalid_provider_response",
    );
  }
  return value as unknown as GraphPage;
}

function isDeleted(entry: Record<string, unknown>): boolean {
  return isRecord(entry.deleted) || isRecord(entry["@removed"]);
}

function retryAfterSeconds(value: string | null): number {
  const seconds = value ? Number(value) : 1;
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(30, Math.ceil(seconds))
    : 1;
}

function boundedLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new MicrosoftConnectorError(
      `Microsoft result limit must be between 1 and ${MAX_PAGE_SIZE}.`,
      "configuration",
    );
  }
  return value;
}

function boundedQuery(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || hasControlCharacters(trimmed)) {
    throw new MicrosoftConnectorError(
      "Microsoft search query is invalid.",
      "configuration",
    );
  }
  return trimmed;
}

function boundedProviderIdentifier(value: string): string {
  if (!value || value.length > 2_048 || hasControlCharacters(value)) {
    throw new MicrosoftConnectorError(
      "Microsoft provider identifier is invalid.",
      "configuration",
    );
  }
  return value;
}

function escapeSearch(value: string): string {
  return boundedQuery(value).replace(/["\\]/g, " ");
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => character.charCodeAt(0) < 32);
}

function escapeODataLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function safeLocator(value: string): string {
  return encodeURIComponent(value).slice(0, 2_048);
}

function optionalMicrosoftDeepLink(
  value: unknown,
  family: "outlook" | "sharepoint",
): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hostname !== url.hostname.toLowerCase()
    ) {
      return undefined;
    }
    const host = url.hostname.toLowerCase();
    const approved =
      family === "outlook"
        ? [
            "outlook.cloud.microsoft",
            "outlook.office.com",
            "outlook.office365.com",
          ].includes(host)
        : host === "sharepoint.com" || host.endsWith(".sharepoint.com");
    return approved ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function parseSharePointSiteUrl(value: string): {
  readonly hostname: string;
  readonly serverRelativePath: string;
} {
  if (typeof value !== "string" || value.length > 2_048) {
    throw new MicrosoftConnectorError(
      "SharePoint site URL is invalid.",
      "configuration",
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MicrosoftConnectorError(
      "SharePoint site URL is invalid.",
      "configuration",
    );
  }
  const hostname = url.hostname.toLowerCase();
  const rawSegments = url.pathname.split("/").filter(Boolean);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname !== hostname ||
    !hostname.endsWith(".sharepoint.com") ||
    rawSegments.length < 2 ||
    !["sites", "teams", "personal"].includes(rawSegments[0]!.toLowerCase()) ||
    rawSegments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /%2f|%5c/i.test(segment) ||
        [...segment].some((character) => character.charCodeAt(0) < 32),
    )
  ) {
    throw new MicrosoftConnectorError(
      "SharePoint site URL must be an exact HTTPS tenant site URL.",
      "configuration",
    );
  }
  return {
    hostname,
    serverRelativePath: rawSegments.map(encodeURIComponent).join("/"),
  };
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const result = optionalString(value[key]);
  if (!result) {
    throw new MicrosoftConnectorError(
      `Microsoft response is missing ${key}.`,
      "invalid_provider_response",
    );
  }
  return result;
}

function boundedRequiredString(
  value: Record<string, unknown>,
  key: string,
  maximumLength: number,
): string {
  const result = boundedOptionalString(value[key], maximumLength, key);
  if (!result) {
    throw new MicrosoftConnectorError(
      `Microsoft response is missing ${key}.`,
      "invalid_provider_response",
    );
  }
  return result;
}

function boundedOptionalString(
  value: unknown,
  maximumLength: number,
  label: string,
): string | undefined {
  const result = optionalString(value);
  if (result !== undefined && result.length > maximumLength) {
    throw new MicrosoftConnectorError(
      `Microsoft ${label} exceeds the permitted size.`,
      "invalid_provider_response",
    );
  }
  return result;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.length > MAX_PROVIDER_STRING_LENGTH) {
    throw new MicrosoftConnectorError(
      "Microsoft response contains an oversized string.",
      "invalid_provider_response",
    );
  }
  return value;
}

async function boundedJson(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new MicrosoftConnectorError(
      "Microsoft response exceeds the permitted size.",
      "invalid_provider_response",
    );
  }
  if (!response.body) {
    throw new MicrosoftConnectorError(
      "Microsoft response body is unavailable.",
      "invalid_provider_response",
    );
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readWithSignal(reader, signal);
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new MicrosoftConnectorError(
          "Microsoft response exceeds the permitted size.",
          "invalid_provider_response",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
    ) as unknown;
  } catch (error) {
    if (error instanceof MicrosoftConnectorError) throw error;
    throw new MicrosoftConnectorError(
      "Microsoft returned invalid JSON.",
      "invalid_provider_response",
    );
  }
}

async function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    await reader.cancel();
    throw new Error("Microsoft request aborted.");
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      void reader.cancel();
      reject(new Error("Microsoft request aborted."));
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

function validTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new MicrosoftConnectorError(
      "Microsoft request timeout is invalid.",
      "configuration",
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function sha256(value: string, encoding: "hex" | "base64url" = "hex"): string {
  return createHash("sha256").update(value).digest(encoding);
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return leftHash.equals(rightHash);
}

function sameScope(left: WorkspaceScope, right: WorkspaceScope): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}

function assertRestoredConnection(connection: ConnectorConnection): void {
  if (
    connection.provider !== "microsoft" ||
    !connection.id.startsWith("conn_ms_") ||
    !connection.externalTenantId ||
    !connection.externalUserId ||
    !connection.grantedScopes.length ||
    !connection.grantedScopes.every(
      (scope) => typeof scope === "string" && scope.length > 0,
    ) ||
    !connection.capabilities.length ||
    !connection.capabilities.every((capability) =>
      ["identity", "mail", "files", "sites"].includes(capability),
    ) ||
    !["connected", "needs_reauthorisation", "revoked"].includes(
      connection.status,
    ) ||
    typeof connection.displayName !== "string" ||
    typeof connection.userPrincipalName !== "string" ||
    Number.isNaN(Date.parse(connection.connectedAt))
  ) {
    throw new MicrosoftConnectorError(
      "Microsoft connection state is invalid.",
      "configuration",
    );
  }
  for (const identifier of [
    connection.scope.tenantId,
    connection.scope.userId,
    connection.scope.workspaceId,
  ]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(identifier)) {
      throw new MicrosoftConnectorError(
        "Microsoft connection scope is invalid.",
        "configuration",
      );
    }
  }
}

export {
  MAX_SHAREPOINT_DOWNLOAD_BYTES,
  MICROSOFT_LIVE_SCOPES,
  MicrosoftLiveClientV1,
  htmlToText,
  validateEmailAddress,
  type MicrosoftAccessTokenSourceV1,
  type MicrosoftCalendarEventV1,
  type MicrosoftDriveContentV1,
  type MicrosoftDriveFileV1,
  type MicrosoftEventDraftInputV1,
  type MicrosoftLiveClientOptionsV1,
  type MicrosoftMailDraftInputV1,
  type MicrosoftMailMessageV1,
  type MicrosoftMailSummaryV1,
} from "./live.js";
