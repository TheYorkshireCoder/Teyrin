import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";

import type { SafeStorage } from "electron";

import type { CloudConnectorOAuthBundleV1 } from "./cloud-connector-promotion.js";
import type { CloudConnectorTokenAuthorityV1 } from "./cloud-connector-token-vault.js";
import { startLoopbackOAuthReceiver } from "./oauth-callback.js";

/**
 * OAuth 2.1 / PKCE (S256) sign-in and OS-encrypted token custody for remote
 * HTTPS MCP servers.
 *
 * Security boundaries:
 * - HTTPS with public URL validation on all endpoints. Main-process HTTP
 *   requests pin the validated address and reject redirects.
 * - Public PKCE S256 client with RFC 7591 Dynamic Client Registration when no
 *   pre-registered client ID is provided.
 * - Constant-time OAuth `state` verification on the ephemeral 127.0.0.1
 *   loopback callback receiver.
 * - Access and refresh tokens stay encrypted in main via Electron `safeStorage`
 *   (mode 0o600 atomic writes) and are NEVER returned to the renderer, model
 *   prompts, tool outputs, or error messages.
 */

const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback" as const;
const DEFAULT_FLOW_TIMEOUT_MS = 5 * 60 * 1_000;
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const MAX_OAUTH_RESPONSE_BYTES = 64 * 1_024;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const SERVER_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

export const MCP_CLIENT_METADATA_URL_ENV_VAR = "TEYRIN_MCP_CLIENT_METADATA_URL";

export type McpOAuthStatusV1 = "connected" | "needs_reauth" | "signed_out";

export interface McpOAuthEncryptionV1 {
  readonly available: () => boolean;
  readonly decrypt: (encrypted: Buffer) => string;
  readonly encrypt: (plaintext: string) => Buffer;
}

export type McpOAuthDnsLookupV1 = (
  hostname: string,
) => Promise<readonly { readonly address: string; readonly family?: number }[]>;

export interface McpOAuthMetadataV1 {
  readonly authorizationEndpoint: string;
  readonly clientIdMetadataDocumentSupported?: boolean;
  readonly issuer: string;
  readonly registrationEndpoint?: string;
  readonly resource?: string;
  readonly scopesSupported?: readonly string[];
  readonly tokenEndpoint: string;
}

export interface DynamicMcpClientRegistrationV1 {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod?: string;
}

export interface StoredMcpOAuthTokensV1 {
  readonly accessToken: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly expiresAt?: string;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly serverId: string;
  readonly tokenEndpoint: string;
  readonly tokenEndpointAuthMethod?: string;
}

export interface McpOAuthConnectInputV1 {
  readonly clientId?: string;
  readonly clientMetadataDocumentUrl?: string;
  readonly scopes?: readonly string[];
  readonly serverId: string;
  readonly serverUrl: string;
}

export interface McpOAuthManagerOptionsV1 {
  readonly clientMetadataDocumentUrl?: string;
  readonly cloudTokenAuthority?: CloudConnectorTokenAuthorityV1;
  readonly dnsLookup?: McpOAuthDnsLookupV1;
  readonly encryption?: McpOAuthEncryptionV1;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImplementation?: typeof fetch;
  readonly flowTimeoutMs?: number;
  readonly httpTimeoutMs?: number;
  readonly now?: () => number;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly vaultDirectory: string;
}

export interface McpOAuthDiscoveryOptionsV1 {
  readonly dnsLookup?: McpOAuthDnsLookupV1;
  readonly fetchImplementation?: typeof fetch;
  readonly httpTimeoutMs?: number;
}

interface EncryptedTokenEnvelope {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

/** Raised when an OAuth MCP server requires interactive sign-in again. */
export class McpOAuthReauthError extends Error {
  readonly code = "needs_reauth" as const;

  constructor(message: string) {
    super(message);
    this.name = "McpOAuthReauthError";
  }
}

export function isMcpOAuthReauthError(
  error: unknown,
): error is McpOAuthReauthError {
  return (
    error instanceof McpOAuthReauthError ||
    (isRecord(error) && error["code"] === "needs_reauth")
  );
}

/**
 * Validates that a URL is strictly HTTPS, has no embedded credentials, and
 * targets a public internet host (never loopback, link-local, RFC 1918, ULA,
 * cloud metadata, or local domain suffixes).
 */
export function assertPublicHttpsUrlSync(
  rawUrl: string,
  label = "MCP OAuth URL",
): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2_048) {
    throw new TypeError(`${label} is invalid.`);
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypeError(`${label} is not a valid URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new TypeError(
      `${label} must use HTTPS without embedded credentials.`,
    );
  }
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host.length > 253 ||
    /[\s\p{C}]/u.test(host) ||
    isBlockedLocalHostname(host)
  ) {
    throw new TypeError(`${label} must target a public HTTPS host.`);
  }
  const bareHost =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bareHost)) {
    if (!isPublicIpAddress(bareHost)) {
      throw new TypeError(`${label} must not target a private or local IP.`);
    }
  } else if (looksLikeNumericIpHost(bareHost)) {
    throw new TypeError(`${label} must not target a numeric IP literal.`);
  }
  return url;
}

/**
 * Validates public HTTPS URL syntax and, when DNS lookup is enabled, verifies
 * every resolved IP address is globally routable at validation time.
 */
export async function assertPublicHttpsUrl(
  rawUrl: string,
  label = "MCP OAuth URL",
  options?: {
    readonly dnsLookup?: McpOAuthDnsLookupV1;
    readonly requireDnsCheck?: boolean;
  },
): Promise<URL> {
  const url = assertPublicHttpsUrlSync(rawUrl, label);
  const host = url.hostname.toLowerCase();
  const bareHost =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bareHost)) {
    return url;
  }
  const lookup =
    options?.dnsLookup ??
    (options?.requireDnsCheck ? defaultDnsLookup : undefined);
  if (!lookup) return url;

  let records: readonly { readonly address: string }[];
  try {
    records = await resolveOAuthHost(
      bareHost,
      lookup,
      AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
    );
  } catch {
    throw new Error(`${label} host could not be resolved.`);
  }
  if (!records.length) {
    throw new Error(`${label} host returned no IP addresses.`);
  }
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw new TypeError(
        `${label} resolved to a private or non-public network address.`,
      );
    }
  }
  return url;
}

/**
 * Validates an OAuth Client ID Metadata Document URL per the MCP OAuth /
 * draft-ietf-oauth-client-id-metadata-document requirements: public HTTPS,
 * non-root path, no fragment, and no embedded credentials.
 */
export function assertClientIdMetadataDocumentUrl(rawUrl: string): string {
  const url = assertPublicHttpsUrlSync(
    rawUrl,
    "MCP OAuth client metadata document URL",
  );
  if (!url.pathname || url.pathname === "/") {
    throw new TypeError(
      "MCP OAuth client metadata document URL must include a non-root path.",
    );
  }
  if (url.hash) {
    throw new TypeError(
      "MCP OAuth client metadata document URL must not include a fragment.",
    );
  }
  return assertClientId(url.toString());
}

/**
 * Resolves the configured HTTPS Client ID Metadata Document URL from an
 * explicit override or `TEYRIN_MCP_CLIENT_METADATA_URL`.
 */
export function resolveMcpClientMetadataDocumentUrl(
  overrideUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = overrideUrl?.trim();
  if (explicit) return assertClientIdMetadataDocumentUrl(explicit);
  const fromEnv = env[MCP_CLIENT_METADATA_URL_ENV_VAR]?.trim();
  if (!fromEnv) return undefined;
  return assertClientIdMetadataDocumentUrl(fromEnv);
}

/**
 * Discovers OAuth 2.1 endpoints for an MCP server via RFC 9728 Protected
 * Resource Metadata followed by RFC 8414 Authorization Server Metadata.
 */
export async function discoverMcpOAuthMetadata(
  serverUrl: string,
  options?: McpOAuthDiscoveryOptionsV1,
): Promise<McpOAuthMetadataV1> {
  const fetchImpl =
    options?.fetchImplementation ?? createPinnedOAuthFetch(options?.dnsLookup);
  const requireDnsCheck = options?.fetchImplementation === undefined;
  const httpTimeoutMs = boundedHttpTimeout(
    options?.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  );
  const validatedServerUrl = await assertPublicHttpsUrl(
    serverUrl,
    "MCP server URL",
    {
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      requireDnsCheck,
    },
  );

  // Step 1: RFC 9728 Protected Resource Metadata.
  const prmCandidates = protectedResourceMetadataUrls(validatedServerUrl);
  let authServerUrl: string | undefined;
  let resource: string | undefined;
  let resourceScopes: readonly string[] | undefined;

  for (const candidate of prmCandidates) {
    const doc = await fetchMetadataJson(candidate, {
      allowNotFound: true,
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      fetchImplementation: fetchImpl,
      httpTimeoutMs,
      label: "Protected resource metadata URL",
      requireDnsCheck,
    });
    if (!doc) continue;
    const servers = doc["authorization_servers"];
    if (Array.isArray(servers)) {
      const first = servers.find(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      );
      if (first) {
        const checked = await assertPublicHttpsUrl(
          first,
          "Authorization server URL",
          {
            ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
            requireDnsCheck,
          },
        );
        authServerUrl = checked.toString();
      }
    }
    if (typeof doc["resource"] === "string" && doc["resource"].trim()) {
      const checkedResource = await assertPublicHttpsUrl(
        doc["resource"],
        "Protected resource URL",
        {
          ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
          requireDnsCheck,
        },
      );
      resource = checkedResource.toString();
    }
    resourceScopes = parseScopesList(doc["scopes_supported"]);
    if (authServerUrl) break;
  }

  // Fallback to the server's own origin when RFC 9728 isn't published.
  const issuerBase = new URL(authServerUrl ?? validatedServerUrl.origin);

  // Step 2: RFC 8414 Authorization Server Metadata.
  const asCandidates = authorizationServerMetadataCandidates(issuerBase);
  let asDoc: Record<string, unknown> | undefined;
  let expectedIssuer: string | undefined;
  for (const candidate of asCandidates) {
    const doc = await fetchMetadataJson(candidate.url, {
      allowNotFound: true,
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      fetchImplementation: fetchImpl,
      httpTimeoutMs,
      label: "Authorization server metadata URL",
      requireDnsCheck,
    });
    if (doc) {
      asDoc = doc;
      expectedIssuer = candidate.expectedIssuer;
      break;
    }
  }
  if (!asDoc || !expectedIssuer) {
    throw new Error(
      "Could not discover OAuth 2.1 metadata for this MCP server.",
    );
  }

  const rawAuthEndpoint = asDoc["authorization_endpoint"];
  const rawTokenEndpoint = asDoc["token_endpoint"];
  if (
    typeof rawAuthEndpoint !== "string" ||
    typeof rawTokenEndpoint !== "string"
  ) {
    throw new Error(
      "The MCP server's OAuth metadata is missing required authorization or token endpoints.",
    );
  }

  const methods = asDoc["code_challenge_methods_supported"];
  if (
    Array.isArray(methods) &&
    methods.length > 0 &&
    !methods.includes("S256")
  ) {
    throw new Error("The MCP authorization server does not support PKCE S256.");
  }

  const authorizationEndpoint = (
    await assertPublicHttpsUrl(rawAuthEndpoint, "Authorization endpoint", {
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      requireDnsCheck,
    })
  ).toString();
  const tokenEndpoint = (
    await assertPublicHttpsUrl(rawTokenEndpoint, "Token endpoint", {
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      requireDnsCheck,
    })
  ).toString();

  let registrationEndpoint: string | undefined;
  if (typeof asDoc["registration_endpoint"] === "string") {
    registrationEndpoint = (
      await assertPublicHttpsUrl(
        asDoc["registration_endpoint"],
        "Dynamic registration endpoint",
        {
          ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
          requireDnsCheck,
        },
      )
    ).toString();
  }

  const rawIssuer = asDoc["issuer"];
  if (typeof rawIssuer !== "string" || !rawIssuer.trim()) {
    throw new Error(
      "The MCP server's OAuth metadata is missing a valid issuer.",
    );
  }
  const parsedIssuer = await assertPublicHttpsUrl(
    rawIssuer,
    "OAuth issuer URL",
    {
      ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      requireDnsCheck,
    },
  );
  if (parsedIssuer.search || parsedIssuer.hash) {
    throw new Error(
      "The MCP server's OAuth issuer must not include a query or fragment.",
    );
  }
  const expectedIssuerUrl = new URL(expectedIssuer);
  if (
    normalizeIssuerUrl(parsedIssuer) !== normalizeIssuerUrl(expectedIssuerUrl)
  ) {
    throw new Error(
      "The MCP server's OAuth metadata issuer does not match the expected authorization server.",
    );
  }
  const issuer = normalizeIssuerUrl(parsedIssuer);

  const scopesSupported =
    resourceScopes ?? parseScopesList(asDoc["scopes_supported"]);
  const clientIdMetadataDocumentSupported =
    asDoc["client_id_metadata_document_supported"] === true;

  return {
    authorizationEndpoint,
    ...(clientIdMetadataDocumentSupported
      ? { clientIdMetadataDocumentSupported: true }
      : {}),
    issuer,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(resource ? { resource } : {}),
    ...(scopesSupported?.length ? { scopesSupported } : {}),
    tokenEndpoint,
  };
}

/**
 * Registers Teyrin as a public PKCE desktop client (RFC 7591).
 */
export async function registerDynamicMcpClient(input: {
  readonly dnsLookup?: McpOAuthDnsLookupV1;
  readonly fetchImplementation?: typeof fetch;
  readonly httpTimeoutMs?: number;
  readonly redirectUri: string;
  readonly registrationEndpoint: string;
}): Promise<DynamicMcpClientRegistrationV1> {
  assertLoopbackRedirectUri(input.redirectUri);
  const fetchImpl =
    input.fetchImplementation ?? createPinnedOAuthFetch(input.dnsLookup);
  const requireDnsCheck = input.fetchImplementation === undefined;
  const httpTimeoutMs = boundedHttpTimeout(
    input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  );
  const endpoint = await assertPublicHttpsUrl(
    input.registrationEndpoint,
    "Dynamic registration endpoint",
    {
      ...(input.dnsLookup ? { dnsLookup: input.dnsLookup } : {}),
      requireDnsCheck,
    },
  );
  const response = await fetchImpl(endpoint.toString(), {
    body: JSON.stringify({
      application_type: "native",
      client_name: "Teyrin",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [input.redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(httpTimeoutMs),
  });
  if (!response.ok) {
    discardOAuthResponse(response);
    throw new Error(
      `The MCP server refused dynamic client registration (HTTP ${response.status}).`,
    );
  }
  const parsed = await readBoundedJson(response, "client registration");
  const clientId = parsed["client_id"];
  if (typeof clientId !== "string") {
    throw new Error("Dynamic client registration returned no client_id.");
  }
  const rawSecret = parsed["client_secret"];
  const clientSecret =
    typeof rawSecret === "string" && rawSecret.trim().length > 0
      ? assertSecretToken(rawSecret.trim(), "client secret")
      : undefined;
  const rawAuthMethod = parsed["token_endpoint_auth_method"];
  const tokenEndpointAuthMethod =
    typeof rawAuthMethod === "string" &&
    rawAuthMethod.trim().length > 0 &&
    rawAuthMethod.trim().length <= 64
      ? rawAuthMethod.trim()
      : undefined;
  return {
    clientId: assertClientId(clientId),
    ...(clientSecret ? { clientSecret } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
  };
}

/**
 * Manages OAuth 2.1 PKCE browser sign-in, encrypted token custody, transparent
 * token refresh, and token revocation for remote HTTP MCP servers.
 */
export class McpOAuthManager {
  readonly #clientMetadataDocumentUrl?: string;
  #cloudTokenAuthority?: CloudConnectorTokenAuthorityV1;
  readonly #dnsLookup?: McpOAuthDnsLookupV1;
  #encryption: McpOAuthEncryptionV1 | undefined;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #fetchImplementation?: typeof fetch;
  readonly #flowTimeoutMs: number;
  readonly #httpTimeoutMs: number;
  readonly #now: () => number;
  readonly #openExternal: (url: string) => Promise<void>;
  readonly #vaultDirectory: string;
  readonly #activeCancels = new Map<string, () => void>();
  readonly #refreshInFlight = new Map<string, Promise<string>>();
  readonly #statuses = new Map<string, McpOAuthStatusV1>();

  constructor(options: McpOAuthManagerOptionsV1) {
    if (!options.vaultDirectory || !options.vaultDirectory.trim()) {
      throw new TypeError("MCP OAuth vault directory is required.");
    }
    this.#env = options.env;
    this.#clientMetadataDocumentUrl = resolveMcpClientMetadataDocumentUrl(
      options.clientMetadataDocumentUrl,
      options.env ?? process.env,
    );
    this.#cloudTokenAuthority = options.cloudTokenAuthority;
    this.#dnsLookup = options.dnsLookup;
    this.#encryption = options.encryption;
    this.#fetchImplementation = options.fetchImplementation;
    this.#flowTimeoutMs = boundedFlowTimeout(
      options.flowTimeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS,
    );
    this.#httpTimeoutMs = boundedHttpTimeout(
      options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#openExternal =
      options.openExternal ??
      (async (url: string) => {
        const { shell } = await import("electron");
        return shell.openExternal(url);
      });
    this.#vaultDirectory = options.vaultDirectory;
  }

  /**
   * Runs the full OAuth 2.1 PKCE S256 browser sign-in flow for one remote MCP
   * server and persists the resulting tokens encrypted via OS safeStorage.
   */
  async connect(input: McpOAuthConnectInputV1): Promise<McpOAuthStatusV1> {
    const serverId = assertServerId(input.serverId);
    const encryption = await this.#resolveEncryption();
    if (!encryption.available()) {
      throw new Error("Secure storage is unavailable for MCP OAuth tokens.");
    }
    if (this.#activeCancels.has(serverId)) {
      throw new Error("Finish or cancel the active MCP sign-in first.");
    }

    const fetchImpl =
      this.#fetchImplementation ?? createPinnedOAuthFetch(this.#dnsLookup);
    const requireDnsCheck = this.#fetchImplementation === undefined;
    const metadata = await discoverMcpOAuthMetadata(input.serverUrl, {
      ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
      ...(this.#fetchImplementation
        ? { fetchImplementation: this.#fetchImplementation }
        : {}),
      httpTimeoutMs: this.#httpTimeoutMs,
    });

    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256")
      .update(codeVerifier, "utf8")
      .digest("base64url");

    let activeClientId = "";
    let activeClientSecret: string | undefined;
    let activeTokenEndpointAuthMethod: string | undefined;
    let settle: (tokens: StoredMcpOAuthTokensV1) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const completed = new Promise<StoredMcpOAuthTokensV1>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    completed.catch(() => undefined);

    const receiver = await startLoopbackOAuthReceiver({
      formatError: (error) =>
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Return to Teyrin and try the connection again.",
      host: "127.0.0.1",
      isExpectedTerminalState: (candidate) =>
        constantTimeEqual(candidate, state),
      onCallback: async (callback) => {
        try {
          if (!constantTimeEqual(callback.state, state) || !callback.code) {
            throw new Error("MCP authorisation state did not match.");
          }
          const tokens = await this.#exchangeAuthorizationCode({
            clientId: activeClientId,
            ...(activeClientSecret ? { clientSecret: activeClientSecret } : {}),
            code: callback.code,
            codeVerifier,
            fetchImpl,
            redirectUri: receiver.redirectUri,
            requireDnsCheck,
            ...(metadata.resource ? { resource: metadata.resource } : {}),
            serverId,
            tokenEndpoint: metadata.tokenEndpoint,
            ...(activeTokenEndpointAuthMethod
              ? { tokenEndpointAuthMethod: activeTokenEndpointAuthMethod }
              : {}),
          });
          settle(tokens);
        } catch (error) {
          const safe = scrubMcpOAuthError(error, [
            callback.code,
            codeVerifier,
            activeClientSecret,
          ]);
          fail(safe);
          throw safe;
        }
      },
      onStateMismatch: () =>
        fail(new Error("MCP authorisation state did not match.")),
      onTerminal: () =>
        fail(new Error("MCP sign-in was cancelled or denied by the provider.")),
      path: OAUTH_CALLBACK_PATH,
      port: 0,
    });

    this.#activeCancels.set(serverId, () => {
      fail(new Error("MCP sign-in was cancelled."));
      receiver.close();
    });
    const timer = setTimeout(() => {
      fail(new Error("MCP sign-in timed out."));
    }, this.#flowTimeoutMs);

    try {
      const configuredMetadataDocUrl = input.clientMetadataDocumentUrl?.trim()
        ? assertClientIdMetadataDocumentUrl(input.clientMetadataDocumentUrl)
        : (this.#clientMetadataDocumentUrl ??
          resolveMcpClientMetadataDocumentUrl(
            undefined,
            this.#env ?? process.env,
          ));

      if (input.clientId !== undefined && input.clientId.trim().length > 0) {
        activeClientId = assertClientId(input.clientId);
      } else if (
        metadata.clientIdMetadataDocumentSupported === true &&
        configuredMetadataDocUrl
      ) {
        await assertPublicHttpsUrl(
          configuredMetadataDocUrl,
          "MCP OAuth client metadata document URL",
          {
            ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
            requireDnsCheck,
          },
        );
        activeClientId = configuredMetadataDocUrl;
        activeTokenEndpointAuthMethod = "none";
      } else if (metadata.registrationEndpoint) {
        const registered = await registerDynamicMcpClient({
          ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
          ...(this.#fetchImplementation
            ? { fetchImplementation: this.#fetchImplementation }
            : {}),
          httpTimeoutMs: this.#httpTimeoutMs,
          redirectUri: receiver.redirectUri,
          registrationEndpoint: metadata.registrationEndpoint,
        });
        activeClientId = registered.clientId;
        activeClientSecret = registered.clientSecret;
        activeTokenEndpointAuthMethod = registered.tokenEndpointAuthMethod;
      } else if (metadata.clientIdMetadataDocumentSupported === true) {
        throw new Error(
          "This MCP server uses OAuth Client ID Metadata Documents and does not support Dynamic Client Registration. Configure TEYRIN_MCP_CLIENT_METADATA_URL or enter a pre-registered OAuth Client ID.",
        );
      } else {
        throw new Error(
          "This MCP server requires a pre-registered OAuth Client ID because it supports neither Client ID Metadata Documents nor automatic Dynamic Client Registration.",
        );
      }

      const authUrl = new URL(metadata.authorizationEndpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", activeClientId);
      authUrl.searchParams.set("redirect_uri", receiver.redirectUri);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", state);
      const scopes = input.scopes?.length
        ? input.scopes
        : metadata.scopesSupported;
      if (scopes?.length) {
        authUrl.searchParams.set("scope", scopes.join(" "));
      }
      if (metadata.resource) {
        authUrl.searchParams.set("resource", metadata.resource);
      }

      // Strictly re-validate the built HTTPS authorization URL before opening.
      const safeAuthUrl = await assertPublicHttpsUrl(
        authUrl.toString(),
        "Authorization URL",
        {
          ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
          requireDnsCheck,
        },
      );

      await this.#openExternal(safeAuthUrl.toString());
      const tokens = await completed;
      await this.#saveTokens(serverId, tokens);
      this.#statuses.set(serverId, "connected");
      return "connected";
    } finally {
      clearTimeout(timer);
      receiver.close();
      this.#activeCancels.delete(serverId);
    }
  }

  /**
   * Updates or injects the Single-Authority Cloud Token Vault handle used when
   * an MCP OAuth server is promoted to Teyrin Cloud.
   */
  setCloudTokenAuthority(
    authority: CloudConnectorTokenAuthorityV1 | undefined,
  ): void {
    this.#cloudTokenAuthority = authority;
  }

  /**
   * Returns a valid access token for an MCP server.
   * - When promoted to Teyrin Cloud, fetches a short-lived access token
   *   strictly via `POST /v1/cloud-connectors/:id/access-token` (cached until
   *   60s before `expiresAt`, or forced via `forceRefresh: true` on HTTP 401)
   *   and NEVER calls the upstream OAuth provider with a stale local refresh
   *   token!
   * - When not promoted, transparently refreshes expiring local tokens via the
   *   stored OS-encrypted refresh token.
   */
  async getValidAccessToken(
    serverId: string,
    options?: { readonly forceRefresh?: boolean },
  ): Promise<string> {
    const id = assertServerId(serverId);
    const promotedConnectorId =
      await this.#cloudTokenAuthority?.resolvePromotedConnectorId({
        mcpServerId: id,
      });
    if (promotedConnectorId && this.#cloudTokenAuthority) {
      try {
        const cloudToken = await this.#cloudTokenAuthority.getAccessToken(
          promotedConnectorId,
          options,
        );
        this.#statuses.set(id, "connected");
        return cloudToken.accessToken;
      } catch {
        this.#statuses.set(id, "needs_reauth");
        throw new McpOAuthReauthError(
          "Your cloud-connected MCP session could not be refreshed. Sign in again to reconnect.",
        );
      }
    }

    const stored = await this.#loadTokens(id);
    if (!stored) {
      this.#statuses.set(id, "needs_reauth");
      throw new McpOAuthReauthError("Sign in to this MCP server to connect.");
    }
    if (
      options?.forceRefresh !== true &&
      !isTokenExpiring(stored.expiresAt, this.#now())
    ) {
      this.#statuses.set(id, "connected");
      return stored.accessToken;
    }
    if (!stored.refreshToken) {
      this.#statuses.set(id, "needs_reauth");
      throw new McpOAuthReauthError(
        "Your MCP session expired. Sign in again to reconnect.",
      );
    }

    const existingRefresh = this.#refreshInFlight.get(id);
    if (existingRefresh) return existingRefresh;

    const refreshPromise = this.#refreshAccessToken(id, stored).finally(() => {
      this.#refreshInFlight.delete(id);
    });
    this.#refreshInFlight.set(id, refreshPromise);
    return refreshPromise;
  }

  /**
   * Main-process-only helper for Finding 4 `/demote` handback.
   * Persists the latest rotated OAuth bundle handed back by Teyrin Cloud into
   * OS `safeStorage` BEFORE the promoted flag is cleared so Desktop resumes
   * local token refreshes seamlessly.
   */
  async importHandedBackOAuthBundle(
    serverId: string,
    bundle: CloudConnectorOAuthBundleV1,
  ): Promise<boolean> {
    const id = assertServerId(serverId);
    const existing = await this.#loadTokens(id);
    const accessToken = assertSecretToken(
      bundle.accessToken.trim(),
      "access token",
    );
    const clientId = bundle.clientId?.trim()
      ? assertClientId(bundle.clientId.trim())
      : existing?.clientId;
    const tokenEndpoint = bundle.tokenEndpoint?.trim()
      ? assertPublicHttpsUrlSync(
          bundle.tokenEndpoint.trim(),
          "Token endpoint",
        ).toString()
      : existing?.tokenEndpoint;
    if (!clientId || !tokenEndpoint) {
      return false;
    }
    const refreshToken = bundle.refreshToken?.trim()
      ? assertSecretToken(bundle.refreshToken.trim(), "refresh token")
      : existing?.refreshToken;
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
    const scope = bundle.scope?.trim() || existing?.scope;
    await this.#saveTokens(id, {
      accessToken,
      clientId,
      ...(existing?.clientSecret
        ? { clientSecret: existing.clientSecret }
        : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshToken ? { refreshToken } : {}),
      ...(scope ? { scope } : {}),
      serverId: id,
      tokenEndpoint,
      ...(existing?.tokenEndpointAuthMethod
        ? { tokenEndpointAuthMethod: existing.tokenEndpointAuthMethod }
        : {}),
    });
    this.#statuses.set(id, "connected");
    return true;
  }

  /** The sign-in made on this computer, if there is one. Never renews it. */
  async storedSignIn(
    serverId: string,
  ): Promise<
    { readonly accessToken: string; readonly renews: boolean } | undefined
  > {
    const stored = await this.#loadTokens(assertServerId(serverId));
    return stored
      ? {
          accessToken: stored.accessToken,
          renews: Boolean(stored.refreshToken ?? stored.expiresAt),
        }
      : undefined;
  }

  /**
   * Main-process-only helper for explicit Phase B cloud connector promotion.
   * Ensures the access token is fresh and returns the stored OAuth bundle for
   * upload to Teyrin Cloud's Single-Authority Token Vault. Never exposed to the
   * renderer.
   */
  async exportStoredOAuthBundle(serverId: string): Promise<
    | {
        readonly accessToken: string;
        readonly clientId?: string;
        readonly expiresAt?: string;
        readonly refreshToken?: string;
        readonly scope?: string;
        readonly tokenEndpoint?: string;
      }
    | undefined
  > {
    const id = assertServerId(serverId);
    const accessToken = await this.getValidAccessToken(id);
    const stored = await this.#loadTokens(id);
    if (!stored) return undefined;
    return {
      accessToken,
      clientId: stored.clientId,
      ...(stored.expiresAt ? { expiresAt: stored.expiresAt } : {}),
      ...(stored.refreshToken ? { refreshToken: stored.refreshToken } : {}),
      ...(stored.scope ? { scope: stored.scope } : {}),
      tokenEndpoint: stored.tokenEndpoint,
    };
  }

  /** Wipes stored OAuth tokens cleanly when a server is removed or disconnected. */
  async clearOAuthTokens(serverId: string): Promise<void> {
    const id = assertServerId(serverId);
    this.#activeCancels.get(id)?.();
    this.#activeCancels.delete(id);
    this.#statuses.set(id, "signed_out");
    try {
      await unlink(this.#tokenPath(id));
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
  }

  /** Marks an OAuth server as needing fresh sign-in (e.g. after HTTP 401). */
  markNeedsReauth(serverId: string): void {
    const id = assertServerId(serverId);
    this.#statuses.set(id, "needs_reauth");
  }

  /** Safe non-secret OAuth status for renderer views. Never returns tokens. */
  getOAuthStatus(serverId: string): McpOAuthStatusV1 {
    const id = assertServerId(serverId);
    const cached = this.#statuses.get(id);
    if (cached) return cached;
    return existsSync(this.#tokenPath(id)) ? "connected" : "signed_out";
  }

  async #exchangeAuthorizationCode(input: {
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly code: string;
    readonly codeVerifier: string;
    readonly fetchImpl: typeof fetch;
    readonly redirectUri: string;
    readonly requireDnsCheck: boolean;
    readonly resource?: string;
    readonly serverId: string;
    readonly tokenEndpoint: string;
    readonly tokenEndpointAuthMethod?: string;
  }): Promise<StoredMcpOAuthTokensV1> {
    const endpoint = await assertPublicHttpsUrl(
      input.tokenEndpoint,
      "Token endpoint",
      {
        ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
        requireDnsCheck: input.requireDnsCheck,
      },
    );
    const baseParams: Record<string, string> = {
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
      ...(input.resource ? { resource: input.resource } : {}),
    };
    const { response, usedAuthMethod } = await this.#postTokenEndpoint({
      baseParams,
      clientId: input.clientId,
      ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
      endpointUrl: endpoint.toString(),
      fetchImpl: input.fetchImpl,
      ...(input.tokenEndpointAuthMethod
        ? { tokenEndpointAuthMethod: input.tokenEndpointAuthMethod }
        : {}),
    });
    if (!response.ok) {
      const detail = await readOAuthErrorDetail(response, [
        input.clientSecret,
        input.code,
        input.codeVerifier,
      ]);
      throw new Error(
        detail
          ? `MCP token exchange failed (HTTP ${response.status}: ${detail}).`
          : `MCP token exchange failed (HTTP ${response.status}).`,
      );
    }
    const parsed = await readBoundedJson(response, "token exchange");
    return parseTokenPayload(parsed, {
      clientId: input.clientId,
      ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
      nowMs: this.#now(),
      serverId: input.serverId,
      tokenEndpoint: endpoint.toString(),
      ...(usedAuthMethod ? { tokenEndpointAuthMethod: usedAuthMethod } : {}),
    });
  }

  async #refreshAccessToken(
    serverId: string,
    stored: StoredMcpOAuthTokensV1,
  ): Promise<string> {
    const fetchImpl =
      this.#fetchImplementation ?? createPinnedOAuthFetch(this.#dnsLookup);
    const requireDnsCheck = this.#fetchImplementation === undefined;
    try {
      const endpoint = await assertPublicHttpsUrl(
        stored.tokenEndpoint,
        "Token endpoint",
        {
          ...(this.#dnsLookup ? { dnsLookup: this.#dnsLookup } : {}),
          requireDnsCheck,
        },
      );
      const { response, usedAuthMethod } = await this.#postTokenEndpoint({
        baseParams: {
          client_id: stored.clientId,
          grant_type: "refresh_token",
          refresh_token: stored.refreshToken!,
        },
        clientId: stored.clientId,
        ...(stored.clientSecret ? { clientSecret: stored.clientSecret } : {}),
        endpointUrl: endpoint.toString(),
        fetchImpl,
        ...(stored.tokenEndpointAuthMethod
          ? { tokenEndpointAuthMethod: stored.tokenEndpointAuthMethod }
          : {}),
      });
      if (!response.ok) {
        discardOAuthResponse(response);
        throw new Error(`Refresh failed (HTTP ${response.status}).`);
      }
      const parsed = await readBoundedJson(response, "token refresh");
      const refreshed = parseTokenPayload(parsed, {
        clientId: stored.clientId,
        ...(stored.clientSecret ? { clientSecret: stored.clientSecret } : {}),
        fallbackRefreshToken: stored.refreshToken,
        fallbackScope: stored.scope,
        nowMs: this.#now(),
        serverId,
        tokenEndpoint: endpoint.toString(),
        ...(usedAuthMethod ? { tokenEndpointAuthMethod: usedAuthMethod } : {}),
      });
      await this.#saveTokens(serverId, refreshed);
      this.#statuses.set(serverId, "connected");
      return refreshed.accessToken;
    } catch {
      this.#statuses.set(serverId, "needs_reauth");
      throw new McpOAuthReauthError(
        "Your MCP session could not be refreshed. Sign in again to reconnect.",
      );
    }
  }

  async #postTokenEndpoint(input: {
    readonly baseParams: Readonly<Record<string, string>>;
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly endpointUrl: string;
    readonly fetchImpl: typeof fetch;
    readonly tokenEndpointAuthMethod?: string;
  }): Promise<{
    readonly response: Response;
    readonly usedAuthMethod?: string;
  }> {
    const sendWith = async (mode: "basic" | "post" | "none") => {
      const params = new URLSearchParams(input.baseParams);
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      };
      if (mode === "basic" && input.clientSecret) {
        headers["authorization"] =
          `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`, "utf8").toString("base64")}`;
      } else if (mode === "post" && input.clientSecret) {
        params.set("client_secret", input.clientSecret);
      }
      return input.fetchImpl(input.endpointUrl, {
        body: params.toString(),
        headers,
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.#httpTimeoutMs),
      });
    };

    if (!input.clientSecret) {
      return {
        response: await sendWith("none"),
        ...(input.tokenEndpointAuthMethod
          ? { usedAuthMethod: input.tokenEndpointAuthMethod }
          : {}),
      };
    }

    if (input.tokenEndpointAuthMethod === "client_secret_basic") {
      return {
        response: await sendWith("basic"),
        usedAuthMethod: "client_secret_basic",
      };
    }

    const postResponse = await sendWith("post");
    if (postResponse.status === 401) {
      discardOAuthResponse(postResponse);
      // Some OAuth 2.1 servers issue a client_secret during DCR but require
      // HTTP Basic (`client_secret_basic`) at the token endpoint. Retry once.
      const basicResponse = await sendWith("basic");
      if (basicResponse.ok) {
        return {
          response: basicResponse,
          usedAuthMethod: "client_secret_basic",
        };
      }
      return {
        response: basicResponse,
        usedAuthMethod: input.tokenEndpointAuthMethod ?? "client_secret_post",
      };
    }

    return {
      response: postResponse,
      usedAuthMethod: input.tokenEndpointAuthMethod ?? "client_secret_post",
    };
  }

  async #saveTokens(
    serverId: string,
    tokens: StoredMcpOAuthTokensV1,
  ): Promise<void> {
    const encryption = await this.#resolveEncryption();
    if (!encryption.available()) {
      throw new Error("Secure storage is unavailable for MCP OAuth tokens.");
    }
    await mkdir(this.#vaultDirectory, { recursive: true });
    const envelope: EncryptedTokenEnvelope = {
      algorithm: "os-secure-storage",
      ciphertext: encryption.encrypt(JSON.stringify(tokens)).toString("base64"),
      version: 1,
    };
    const targetPath = this.#tokenPath(serverId);
    const temporaryPath = join(
      this.#vaultDirectory,
      `.${serverId}.${randomUUID()}.tmp`,
    );
    await writeFile(temporaryPath, JSON.stringify(envelope), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporaryPath, targetPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  async #loadTokens(
    serverId: string,
  ): Promise<StoredMcpOAuthTokensV1 | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.#tokenPath(serverId), "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
    const encryption = await this.#resolveEncryption();
    if (!encryption.available()) {
      throw new Error("Secure storage is unavailable for MCP OAuth tokens.");
    }
    try {
      const envelope = JSON.parse(raw) as unknown;
      if (
        !isRecord(envelope) ||
        envelope["version"] !== 1 ||
        envelope["algorithm"] !== "os-secure-storage" ||
        typeof envelope["ciphertext"] !== "string"
      ) {
        throw new Error("Invalid token envelope.");
      }
      const decrypted = encryption.decrypt(
        Buffer.from(envelope["ciphertext"], "base64"),
      );
      const parsed = JSON.parse(decrypted) as unknown;
      if (
        !isRecord(parsed) ||
        parsed["serverId"] !== serverId ||
        typeof parsed["accessToken"] !== "string" ||
        typeof parsed["clientId"] !== "string" ||
        typeof parsed["tokenEndpoint"] !== "string"
      ) {
        throw new Error("Invalid stored token payload.");
      }
      assertSecretToken(parsed["accessToken"], "access token");
      assertClientId(parsed["clientId"]);
      assertPublicHttpsUrlSync(parsed["tokenEndpoint"], "Token endpoint");
      const refreshToken =
        typeof parsed["refreshToken"] === "string"
          ? assertSecretToken(parsed["refreshToken"], "refresh token")
          : undefined;
      const clientSecret =
        typeof parsed["clientSecret"] === "string" &&
        parsed["clientSecret"].trim().length > 0
          ? assertSecretToken(parsed["clientSecret"], "client secret")
          : undefined;
      const tokenEndpointAuthMethod =
        typeof parsed["tokenEndpointAuthMethod"] === "string" &&
        parsed["tokenEndpointAuthMethod"].trim().length > 0 &&
        parsed["tokenEndpointAuthMethod"].trim().length <= 64
          ? parsed["tokenEndpointAuthMethod"].trim()
          : undefined;
      const expiresAt =
        typeof parsed["expiresAt"] === "string" &&
        Number.isFinite(Date.parse(parsed["expiresAt"]))
          ? parsed["expiresAt"]
          : undefined;
      const scope =
        typeof parsed["scope"] === "string" ? parsed["scope"] : undefined;
      return {
        accessToken: parsed["accessToken"],
        clientId: parsed["clientId"],
        ...(clientSecret ? { clientSecret } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(scope ? { scope } : {}),
        serverId,
        tokenEndpoint: parsed["tokenEndpoint"],
        ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
      };
    } catch {
      this.#statuses.set(serverId, "needs_reauth");
      return undefined;
    }
  }

  #tokenPath(serverId: string): string {
    return join(this.#vaultDirectory, `${serverId}.oauth.enc`);
  }

  async #resolveEncryption(): Promise<McpOAuthEncryptionV1> {
    this.#encryption ??= await loadElectronSafeStorageEncryption();
    return this.#encryption;
  }
}

export function createPinnedPublicHttpsFetch(options?: {
  readonly allowRedirects?: boolean;
  readonly dnsLookup?: McpOAuthDnsLookupV1;
}): typeof fetch {
  return createPinnedOAuthFetch(
    options?.dnsLookup ?? defaultDnsLookup,
    options?.allowRedirects ?? false,
  );
}

function createPinnedOAuthFetch(
  lookup = defaultDnsLookup,
  allowRedirects = false,
): typeof fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const url = assertPublicHttpsUrlSync(rawUrl);
    const hostname = url.hostname.replace(/^\[|\]$/gu, "");
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    const records = isIP(hostname)
      ? [{ address: hostname }]
      : await resolveOAuthHost(
          hostname,
          lookup,
          signal ?? AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        );
    signal?.throwIfAborted();
    if (
      !records.length ||
      records.some(({ address }) => !isPublicIpAddress(address))
    ) {
      throw new Error(
        "MCP OAuth endpoint did not resolve exclusively to public addresses.",
      );
    }
    const { address } = records[0]!;
    const family = isIP(address);
    if (family !== 4 && family !== 6) throw new Error("Invalid OAuth address.");
    const body = init?.body;
    if (body != null && typeof body !== "string")
      throw new TypeError("Invalid OAuth request body.");
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (body != null)
      headers.set("content-length", String(Buffer.byteLength(body)));
    const { pinnedPublicResearchLookupV1 } =
      await import("@teyrin/research-fabric");
    signal?.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(
        {
          agent: false,
          headers: Object.fromEntries(headers),
          hostname,
          lookup: pinnedPublicResearchLookupV1({ address, family }),
          method:
            init?.method ?? (input instanceof Request ? input.method : "GET"),
          path: url.pathname + url.search,
          port: url.port || 443,
          rejectUnauthorized: true,
          signal,
        },
        (incoming) => {
          const status = incoming.statusCode ?? 0;
          if (
            status < 200 ||
            status > 599 ||
            (status >= 300 && status < 400 && !allowRedirects)
          ) {
            incoming.destroy();
            reject(
              new Error(
                "MCP OAuth endpoint returned an unsupported HTTP response.",
              ),
            );
            return;
          }
          const responseHeaders = toSafeWebHeaders(incoming.headers);
          if (status >= 300 && status < 400) {
            incoming.destroy();
            resolve(
              new Response(null, {
                headers: responseHeaders,
                status,
              }),
            );
            return;
          }
          if (status === 204 || status === 205) {
            incoming.destroy();
            resolve(new Response(null, { headers: responseHeaders, status }));
            return;
          }
          const chunks = incoming[Symbol.asyncIterator]();
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const { done, value } = await chunks.next();
              if (done) controller.close();
              else controller.enqueue(value);
            },
            cancel() {
              incoming.destroy();
            },
          });
          resolve(new Response(stream, { headers: responseHeaders, status }));
        },
      );
      request.on("error", () =>
        reject(new Error("MCP OAuth HTTPS request failed.")),
      );
      request.end(body ?? undefined);
    });
  };
}

function discardOAuthResponse(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function resolveOAuthHost(
  hostname: string,
  lookup: McpOAuthDnsLookupV1,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  return new Promise<Awaited<ReturnType<McpOAuthDnsLookupV1>>>(
    (resolve, reject) => {
      const abort = () => reject(new Error("MCP OAuth DNS lookup timed out."));
      signal.addEventListener("abort", abort, { once: true });
      void Promise.resolve()
        .then(() => lookup(hostname))
        .then(resolve, reject)
        .finally(() => {
          signal.removeEventListener("abort", abort);
        });
    },
  );
}

async function fetchMetadataJson(
  url: string,
  options: {
    readonly allowNotFound: boolean;
    readonly dnsLookup?: McpOAuthDnsLookupV1;
    readonly fetchImplementation: typeof fetch;
    readonly httpTimeoutMs: number;
    readonly label: string;
    readonly requireDnsCheck: boolean;
  },
): Promise<Record<string, unknown> | undefined> {
  const checked = await assertPublicHttpsUrl(url, options.label, {
    ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    requireDnsCheck: options.requireDnsCheck,
  });
  const response = await options.fetchImplementation(checked.toString(), {
    headers: { accept: "application/json" },
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(options.httpTimeoutMs),
  });
  if (response.status === 404 && options.allowNotFound) {
    discardOAuthResponse(response);
    return undefined;
  }
  if (!response.ok) {
    discardOAuthResponse(response);
    if (
      options.allowNotFound &&
      response.status >= 400 &&
      response.status < 500
    ) {
      return undefined;
    }
    throw new Error(`OAuth metadata request failed (HTTP ${response.status}).`);
  }
  return readBoundedJson(response, "OAuth metadata");
}

async function readBoundedJson(
  response: Response,
  label: string,
): Promise<Record<string, unknown>> {
  const body = await readBoundedOAuthText(response, label);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`MCP ${label} response was not valid JSON.`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`MCP ${label} response had an unexpected format.`);
  }
  return parsed;
}

async function readBoundedOAuthText(
  response: Response,
  label: string,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OAUTH_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error(`MCP ${label} response exceeded its permitted size.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

async function readOAuthErrorDetail(
  response: Response,
  knownSecrets: readonly (string | undefined)[],
): Promise<string | undefined> {
  try {
    const body = await readBoundedOAuthText(response, "error");
    if (!body) return undefined;
    const parsed = JSON.parse(body) as unknown;
    if (!isRecord(parsed)) return undefined;
    const code =
      typeof parsed["error"] === "string" ? parsed["error"].trim() : "";
    const description =
      typeof parsed["error_description"] === "string"
        ? parsed["error_description"].trim()
        : "";
    const raw =
      code && description ? `${code} — ${description}` : code || description;
    if (!raw) return undefined;
    return scrubMcpOAuthError(new Error(raw), knownSecrets).message.slice(
      0,
      200,
    );
  } catch {
    return undefined;
  }
}

function parseTokenPayload(
  payload: Record<string, unknown>,
  context: {
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly fallbackRefreshToken?: string;
    readonly fallbackScope?: string;
    readonly nowMs: number;
    readonly serverId: string;
    readonly tokenEndpoint: string;
    readonly tokenEndpointAuthMethod?: string;
  },
): StoredMcpOAuthTokensV1 {
  const accessToken = payload["access_token"];
  if (typeof accessToken !== "string") {
    throw new Error("MCP OAuth server did not return an access token.");
  }
  assertSecretToken(accessToken, "access token");
  const refreshToken =
    typeof payload["refresh_token"] === "string" &&
    payload["refresh_token"].trim().length > 0
      ? assertSecretToken(payload["refresh_token"], "refresh token")
      : context.fallbackRefreshToken;
  const expiresIn = payload["expires_in"];
  const expiresAt =
    typeof expiresIn === "number" &&
    Number.isFinite(expiresIn) &&
    expiresIn > 0 &&
    expiresIn <= 365 * 24 * 60 * 60
      ? new Date(context.nowMs + Math.floor(expiresIn * 1_000)).toISOString()
      : undefined;
  const scope =
    typeof payload["scope"] === "string" && payload["scope"].trim()
      ? payload["scope"].trim().slice(0, 1_024)
      : context.fallbackScope;
  return {
    accessToken,
    clientId: context.clientId,
    ...(context.clientSecret ? { clientSecret: context.clientSecret } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(scope ? { scope } : {}),
    serverId: context.serverId,
    tokenEndpoint: context.tokenEndpoint,
    ...(context.tokenEndpointAuthMethod
      ? { tokenEndpointAuthMethod: context.tokenEndpointAuthMethod }
      : {}),
  };
}

function protectedResourceMetadataUrls(serverUrl: URL): readonly string[] {
  const trimmedPath = serverUrl.pathname.replace(/\/+$/u, "");
  const rootUrl = `${serverUrl.origin}/.well-known/oauth-protected-resource`;
  if (!trimmedPath || trimmedPath === "/") return [rootUrl];
  return [
    `${serverUrl.origin}/.well-known/oauth-protected-resource${trimmedPath}`,
    rootUrl,
  ];
}

function authorizationServerMetadataCandidates(
  issuerUrl: URL,
): readonly { readonly expectedIssuer: string; readonly url: string }[] {
  const trimmedPath = issuerUrl.pathname.replace(/\/+$/u, "");
  const rootUrl = `${issuerUrl.origin}/.well-known/oauth-authorization-server`;
  if (!trimmedPath || trimmedPath === "/") {
    return [{ expectedIssuer: issuerUrl.origin, url: rootUrl }];
  }
  return [
    {
      expectedIssuer: `${issuerUrl.origin}${trimmedPath}`,
      url: `${issuerUrl.origin}/.well-known/oauth-authorization-server${trimmedPath}`,
    },
    { expectedIssuer: issuerUrl.origin, url: rootUrl },
  ];
}

function normalizeIssuerUrl(url: URL): string {
  const trimmedPath = url.pathname.replace(/\/+$/u, "");
  return trimmedPath ? `${url.origin}${trimmedPath}` : url.origin;
}

function parseScopesList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scopes = value
    .filter(
      (entry): entry is string =>
        typeof entry === "string" &&
        entry.trim().length > 0 &&
        entry.length <= 200 &&
        !/[\s\p{C}]/u.test(entry),
    )
    .slice(0, 32);
  return scopes.length ? scopes : undefined;
}

function isTokenExpiring(
  expiresAt: string | undefined,
  nowMs: number,
): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return true;
  return parsed - nowMs <= TOKEN_EXPIRY_SKEW_MS;
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function scrubMcpOAuthError(
  error: unknown,
  knownSecrets: readonly (string | undefined)[],
): Error {
  let message =
    error instanceof Error && error.message
      ? error.message
      : "MCP sign-in could not be completed.";
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      message = message.split(secret).join("[redacted]");
    }
  }
  message = message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, "Bearer [redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
      "[redacted]",
    )
    .slice(0, 300);
  return new Error(message);
}

function isBlockedLocalHostname(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata.google.internal"
  );
}

function looksLikeNumericIpHost(host: string): boolean {
  // Reject integer/hex/octal IPv4 forms like 2130706433, 0x7f000001, 0177.0.0.1.
  return /^(?:0x[0-9a-f]+|[0-9]+(?:\.[0-9]+){0,3})$/iu.test(host);
}

function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

function isPublicIpv4(address: string): boolean {
  const parts = address.split(".").map((segment) => Number(segment));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24 & TEST-NET-1
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // Multicast & reserved
  return true;
}

function toSafeWebHeaders(
  incoming: Record<string, string | string[] | undefined>,
): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        try {
          headers.append(key, entry);
        } catch {
          // Ignore malformed provider header entries.
        }
      }
    } else {
      try {
        headers.set(key, value);
      } catch {
        // Ignore malformed provider header entries.
      }
    }
  }
  return headers;
}

function parseIpv6Hextets(address: string): readonly number[] | undefined {
  const lower = address.toLowerCase().split("%")[0] ?? "";
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4 = normalized.slice(lastColon + 1);
    if (isIP(ipv4) !== 4) return undefined;
    const octets = ipv4.split(".").map((part) => Number(part));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right =
    halves.length === 2 && halves[1]
      ? halves[1].split(":").filter(Boolean)
      : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const parts = [
    ...left,
    ...(halves.length === 2 ? Array<string>(missing).fill("0") : []),
    ...right,
  ];
  if (parts.length !== 8) return undefined;
  const hextets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/u.test(part)) return undefined;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isPublicIpv6(address: string): boolean {
  const hextets = parseIpv6Hextets(address);
  if (!hextets) return false;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Unspecified :: and loopback ::1
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    if (h6 === 0 && (h7 === 0 || h7 === 1)) return false;
    // IPv4-compatible IPv6 ::w.x.y.z — block completely (deprecated & SSRF bypass)
    return false;
  }
  // IPv4-mapped ::ffff:w.x.y.z
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0xffff
  ) {
    return isPublicIpv4(
      `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`,
    );
  }
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b) return false;
  // Discard prefix 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return false;
  // Teredo 2001:0000::/32 and documentation 2001:db8::/32
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return false;
  // 6to4 2002::/16 (embeds IPv4 in h1:h2)
  if (h0 === 0x2002) {
    return isPublicIpv4(
      `${(h1 >> 8) & 0xff}.${h1 & 0xff}.${(h2 >> 8) & 0xff}.${h2 & 0xff}`,
    );
  }
  // fc00::/7 (Unique Local Addresses)
  if ((h0 & 0xfe00) === 0xfc00) return false;
  // fe80::/10 (Link-local) & fec0::/10 (Site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return false;
  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return false;
  // Only global unicast 2000::/3 is publicly routable
  return (h0 & 0xe000) === 0x2000;
}

async function defaultDnsLookup(
  hostname: string,
): Promise<readonly { readonly address: string; readonly family?: number }[]> {
  return dnsLookupDefault(hostname, { all: true, verbatim: true });
}

async function loadElectronSafeStorageEncryption(): Promise<McpOAuthEncryptionV1> {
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

function assertLoopbackRedirectUri(redirectUri: string): void {
  const url = new URL(redirectUri);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password
  ) {
    throw new TypeError(
      "MCP OAuth redirect URI must be an exact loopback URL.",
    );
  }
}

function assertServerId(value: string): string {
  if (typeof value !== "string" || !SERVER_ID_PATTERN.test(value)) {
    throw new TypeError("MCP server identifier is invalid.");
  }
  return value;
}

function assertClientId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\s\p{C}]/u.test(trimmed)) {
    throw new TypeError("MCP OAuth client identifier is invalid.");
  }
  return trimmed;
}

function assertSecretToken(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 4 ||
    value.length > 16_384 ||
    /[\s\p{C}]/u.test(value)
  ) {
    throw new Error(`MCP OAuth ${label} is invalid.`);
  }
  return value;
}

function boundedFlowTimeout(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1_000 ||
    value > 15 * 60 * 1_000
  ) {
    throw new TypeError("MCP OAuth flow timeout is invalid.");
  }
  return value;
}

function boundedHttpTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 500 || value > 120_000) {
    throw new TypeError("MCP OAuth HTTP timeout is invalid.");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
