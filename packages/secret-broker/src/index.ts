import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CloudflareSecretBroker } from "@teyrin/cloudflare-connector";
import type { GitHubSecretBroker } from "@teyrin/github-connector";
import type { GoogleRefreshCredentialBrokerV1 } from "@teyrin/google-connector";
import type {
  FetchImplementation,
  SecretBroker,
} from "@teyrin/microsoft-connector";
import type { NotionSecretBroker } from "@teyrin/notion-connector";
import type { SentrySecretBroker } from "@teyrin/sentry-connector";
import type { SupabaseSecretBroker } from "@teyrin/supabase-connector";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1_024;

export interface SecretEncryption {
  readonly available: () => boolean;
  readonly decrypt: (encrypted: Buffer) => string;
  readonly encrypt: (plaintext: string) => Buffer;
}

export class SecretBrokerError extends Error {
  constructor(
    message: string,
    readonly code:
      | "consent_required"
      | "credential_missing"
      | "secure_storage_unavailable"
      | "token_refresh_failed",
  ) {
    super(message);
    this.name = "SecretBrokerError";
  }
}

interface EncryptedEnvelope {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

interface BoundSecretBrokerOptions {
  readonly binding: string;
  readonly directory: string;
  readonly encryption: SecretEncryption;
}

interface EncryptedFileVaultConfig {
  readonly binding?: string;
  readonly decryptErrorMessage: string;
  readonly directory: string;
  readonly encryption: SecretEncryption;
  readonly filePrefix?: string;
  readonly missingMessage: string;
  readonly providerLabel: string;
  readonly requireBinding: boolean;
}

/**
 * Shared OS-encrypted credential file vault used by all provider brokers.
 *
 * Enforces fail-closed secure-storage availability, atomic 0o600 writes via a
 * per-write temporary file, v1 envelope verification, and non-leaking error
 * normalisation so decrypted bytes or raw parser diagnostics never escape.
 */
class EncryptedFileVault {
  readonly #decryptErrorMessage: string;
  readonly #directory: string;
  readonly #encryption: SecretEncryption;
  readonly #filePrefix?: string;
  readonly #missingMessage: string;

  constructor(config: EncryptedFileVaultConfig) {
    if (config.requireBinding) {
      if (!config.directory || !config.binding?.trim()) {
        throw new SecretBrokerError(
          `${config.providerLabel} secret broker scope binding is required.`,
          "secure_storage_unavailable",
        );
      }
    } else {
      if (!config.directory) {
        throw new SecretBrokerError(
          "Secret broker directory is required.",
          "secure_storage_unavailable",
        );
      }
      if (config.binding !== undefined && !config.binding.trim()) {
        throw new SecretBrokerError(
          "Secret broker binding is invalid.",
          "secure_storage_unavailable",
        );
      }
    }
    this.#decryptErrorMessage = config.decryptErrorMessage;
    this.#directory = config.directory;
    this.#encryption = config.encryption;
    this.#filePrefix = config.filePrefix;
    this.#missingMessage = config.missingMessage;
    this.requireEncryption();
  }

  requireEncryption(): void {
    if (!this.#encryption.available()) {
      throw new SecretBrokerError(
        "Operating-system secure storage is unavailable.",
        "secure_storage_unavailable",
      );
    }
  }

  async store(key: string, payload: unknown): Promise<void> {
    this.requireEncryption();
    await mkdir(this.#directory, { recursive: true });
    const envelope: EncryptedEnvelope = {
      algorithm: "os-secure-storage",
      ciphertext: this.#encryption
        .encrypt(JSON.stringify(payload))
        .toString("base64"),
      version: 1,
    };
    const temporaryPath = this.#temporaryPath(key);
    await writeFile(temporaryPath, JSON.stringify(envelope), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(temporaryPath, this.#path(key));
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  async load<T>(
    key: string,
    parse: (value: Record<string, unknown>) => T,
  ): Promise<T> {
    this.requireEncryption();
    try {
      const envelope: unknown = JSON.parse(
        await readFile(this.#path(key), "utf8"),
      );
      if (
        !isRecord(envelope) ||
        envelope.version !== 1 ||
        envelope.algorithm !== "os-secure-storage" ||
        typeof envelope.ciphertext !== "string"
      ) {
        throw new Error("invalid credential envelope");
      }
      const value: unknown = JSON.parse(
        this.#encryption.decrypt(Buffer.from(envelope.ciphertext, "base64")),
      );
      if (!isRecord(value)) {
        throw new Error("invalid credential payload");
      }
      return parse(value);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        throw new SecretBrokerError(this.#missingMessage, "credential_missing");
      }
      if (error instanceof SecretBrokerError) throw error;
      throw new SecretBrokerError(
        this.#decryptErrorMessage,
        "secure_storage_unavailable",
      );
    }
  }

  async revoke(key: string): Promise<void> {
    try {
      await unlink(this.#path(key));
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
  }

  #path(key: string): string {
    return join(
      this.#directory,
      this.#filePrefix
        ? `${this.#filePrefix}_${key}.credential.json`
        : `${key}.credential.json`,
    );
  }

  #temporaryPath(key: string): string {
    return join(
      this.#directory,
      this.#filePrefix
        ? `.${this.#filePrefix}.${key}.${randomUUID()}.tmp`
        : `.${key}.${randomUUID()}.tmp`,
    );
  }
}

/**
 * Scope-bound encrypted file vault that seals `provider` and `binding` into
 * every stored payload and verifies both on every read.
 */
class BoundEncryptedFileVault<
  Provider extends string,
> extends EncryptedFileVault {
  readonly #binding: string;
  readonly #provider: Provider;

  constructor(
    options: BoundSecretBrokerOptions,
    config: {
      readonly provider: Provider;
      readonly providerLabel: string;
      readonly scopeDescription: string;
    },
  ) {
    super({
      binding: options.binding,
      decryptErrorMessage: `${config.providerLabel} credential could not be decrypted for ${config.scopeDescription}.`,
      directory: options.directory,
      encryption: options.encryption,
      filePrefix: config.provider,
      missingMessage: `${config.providerLabel} credential is unavailable.`,
      providerLabel: config.providerLabel,
      requireBinding: true,
    });
    this.#binding = options.binding;
    this.#provider = config.provider;
  }

  storeBound(key: string, fields: Record<string, unknown>): Promise<void> {
    return this.store(key, {
      ...fields,
      binding: this.#binding,
      provider: this.#provider,
    });
  }

  loadBound<T>(
    key: string,
    parse: (value: Record<string, unknown>) => T,
  ): Promise<T> {
    return this.load(key, (value) => {
      if (
        value.provider !== this.#provider ||
        value.binding !== this.#binding
      ) {
        throw new Error(`invalid ${this.#provider} credential binding`);
      }
      return parse(value);
    });
  }
}

interface BoundTokenVaultSpec<Provider extends string> {
  readonly connectionIdPattern: RegExp;
  readonly provider: Provider;
  readonly providerLabel: string;
  readonly resource?: {
    readonly errorMessage: string;
    readonly field: string;
    readonly pattern: RegExp;
  };
  readonly scopeDescription: string;
  readonly invalidCredentialMessage: string;
  readonly tokenField: string;
}

/**
 * Parameterised single-token vault for developer providers that seal one secret
 * token to a canonical workspace binding (and optionally a provider resource).
 */
class BoundTokenVault<Provider extends string> {
  readonly #spec: BoundTokenVaultSpec<Provider>;
  readonly #vault: BoundEncryptedFileVault<Provider>;

  constructor(
    options: BoundSecretBrokerOptions,
    spec: BoundTokenVaultSpec<Provider>,
  ) {
    this.#spec = spec;
    this.#vault = new BoundEncryptedFileVault(options, spec);
  }

  async store(
    connectionId: string,
    token: string,
    resourceValue?: string,
  ): Promise<void> {
    this.#assertConnectionId(connectionId);
    this.#assertToken(token);
    this.#assertResource(resourceValue);
    await this.#vault.storeBound(connectionId, {
      [this.#spec.tokenField]: token,
      ...(this.#spec.resource
        ? { [this.#spec.resource.field]: resourceValue }
        : {}),
    });
  }

  async issue(connectionId: string, resourceValue?: string): Promise<string> {
    this.#assertConnectionId(connectionId);
    this.#assertResource(resourceValue);
    return this.#vault.loadBound(connectionId, (value) => {
      const token = value[this.#spec.tokenField];
      if (
        typeof token !== "string" ||
        (this.#spec.resource &&
          value[this.#spec.resource.field] !== resourceValue)
      ) {
        throw new Error(
          `invalid ${this.#spec.providerLabel} credential binding`,
        );
      }
      this.#assertToken(token);
      return token;
    });
  }

  async revoke(connectionId: string): Promise<void> {
    this.#assertConnectionId(connectionId);
    await this.#vault.revoke(connectionId);
  }

  #assertConnectionId(value: string): void {
    assertPattern(
      value,
      this.#spec.connectionIdPattern,
      `${this.#spec.providerLabel} connection identifier is invalid.`,
    );
  }

  #assertResource(value: string | undefined): void {
    if (!this.#spec.resource) return;
    assertPattern(
      value ?? "",
      this.#spec.resource.pattern,
      this.#spec.resource.errorMessage,
    );
  }

  #assertToken(value: string): void {
    assertSecretToken(value, 8, 4_096, this.#spec.invalidCredentialMessage);
  }
}

interface StoredMicrosoftCredential {
  readonly binding?: string;
  readonly clientId: string;
  readonly grantedScopes: readonly string[];
  readonly refreshToken: string;
  readonly tenantId: string;
}

interface StoredGoogleCredential {
  readonly clientId: string;
  readonly connectionId: string;
  readonly grantedScopes: readonly string[];
  readonly grantId?: string;
  readonly refreshToken: string;
}

const PATTERNS = {
  cloudflareAccountId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u,
  cloudflareConnectionId: /^conn_cf_[A-Za-z0-9._-]{1,119}$/u,
  githubConnectionId: /^conn_gh_[A-Za-z0-9._-]{1,119}$/u,
  googleClientId: /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/u,
  googleConnectionId: /^conn_google_[a-f0-9]{24}$/u,
  googleGrantId: /^grant_google_[a-f0-9]{24}$/u,
  microsoftConnectionId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  notionConnectionId: /^conn_nt_[A-Za-z0-9._-]{1,119}$/u,
  sentryConnectionId: /^conn_sn_[A-Za-z0-9._-]{1,119}$/u,
  sentryOrganisationSlug: /^[a-z0-9][a-z0-9._-]{0,63}$/u,
  supabaseConnectionId: /^conn_sb_[A-Za-z0-9._-]{1,119}$/u,
  supabaseProjectRef: /^[a-z0-9]{16,64}$/u,
} as const;

const GOOGLE_OAUTH_ORIGIN = "https://oauth2.googleapis.com";
const GOOGLE_REFRESH_PATH = "/token";
const GOOGLE_APPROVED_SCOPES = new Set([
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
  // Optional, for drafts, sending and new events; each write is approved.
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/gmail.compose",
]);

/** OS-encrypted Google refresh-token custody bound to a principal or grant. */
export class EncryptedFileGoogleSecretBroker implements GoogleRefreshCredentialBrokerV1 {
  readonly #fetch: FetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #vault: BoundEncryptedFileVault<"google">;

  constructor(options: {
    readonly binding: string;
    readonly directory: string;
    readonly encryption: SecretEncryption;
    readonly fetchImplementation?: FetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
  }) {
    this.#vault = new BoundEncryptedFileVault(options, {
      provider: "google",
      providerLabel: "Google",
      scopeDescription: "this scope",
    });
    this.#fetch =
      options.fetchImplementation ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = validTimeout(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "Google",
    );
  }

  async storeGoogleRefreshCredential(input: {
    readonly clientId: string;
    readonly connectionId: string;
    readonly grantedScopes: readonly string[];
    readonly grantId?: string;
    readonly refreshToken: string;
  }): Promise<void> {
    this.#assertIds(input);
    assertPattern(
      input.clientId,
      PATTERNS.googleClientId,
      "Google public client identifier is invalid.",
    );
    assertSecretToken(
      input.refreshToken,
      1,
      8_192,
      "Google refresh credential is invalid.",
    );
    await this.#vault.storeBound(this.#key(input), {
      clientId: input.clientId,
      connectionId: input.connectionId,
      grantedScopes: approvedGoogleScopes(input.grantedScopes),
      ...(input.grantId ? { grantId: input.grantId } : {}),
      refreshToken: input.refreshToken,
    });
  }

  async issueGoogleRefreshCredential(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): Promise<{
    readonly clientId: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
  }> {
    const credential = await this.#load(input);
    return {
      clientId: credential.clientId,
      grantedScopes: [...credential.grantedScopes],
      refreshToken: credential.refreshToken,
    };
  }

  async issueGoogleAccessToken(input: {
    readonly connectionId: string;
    readonly grantId?: string;
    readonly requestedScopes: readonly string[];
  }): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
    const credential = await this.#load(input);
    const requestedScopes = approvedGoogleScopes(input.requestedScopes);
    assertConsentedScopes(credential.grantedScopes, requestedScopes, "Google");
    const refreshed = await exchangeOAuthRefreshToken({
      body: new URLSearchParams({
        client_id: credential.clientId,
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
      }),
      fetch: this.#fetch,
      now: this.#now,
      providerLabel: "Google",
      timeoutMs: this.#requestTimeoutMs,
      url: new URL(GOOGLE_REFRESH_PATH, GOOGLE_OAUTH_ORIGIN).toString(),
    });
    return {
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt,
    };
  }

  async revokeGoogleCredential(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): Promise<void> {
    this.#assertIds(input);
    // A workspace grant is only a local credential projection. Revoking that
    // projection must not revoke the person's principal Google consent. An
    // account disconnect, however, attempts Google's fixed revocation endpoint
    // before local deletion. Local authority is removed even if Google is
    // unavailable, so disconnect still fails closed inside Teyrin.
    if (input.grantId === undefined) {
      try {
        const credential = await this.#load(input);
        await withRequestDeadline(
          this.#requestTimeoutMs,
          "Google",
          async (signal) => {
            const response = await this.#fetch(
              "https://oauth2.googleapis.com/revoke",
              {
                body: new URLSearchParams({
                  token: credential.refreshToken,
                }).toString(),
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                },
                method: "POST",
                redirect: "manual",
                signal,
              },
            );
            await response.body?.cancel();
          },
        );
      } catch {
        // Provider revocation is best-effort; local deletion below is the
        // authoritative Teyrin boundary and must still happen.
      }
    }
    await this.#vault.revoke(this.#key(input));
  }

  async #load(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): Promise<StoredGoogleCredential> {
    this.#assertIds(input);
    return this.#vault.loadBound(this.#key(input), (value) => {
      if (
        value.connectionId !== input.connectionId ||
        value.grantId !== input.grantId ||
        (value.grantId !== undefined && typeof value.grantId !== "string") ||
        typeof value.clientId !== "string" ||
        typeof value.refreshToken !== "string" ||
        !Array.isArray(value.grantedScopes)
      ) {
        throw new Error("invalid Google credential binding");
      }
      assertPattern(
        value.clientId,
        PATTERNS.googleClientId,
        "Google public client identifier is invalid.",
      );
      assertSecretToken(
        value.refreshToken,
        1,
        8_192,
        "Google refresh credential is invalid.",
      );
      return {
        clientId: value.clientId,
        connectionId: value.connectionId,
        grantedScopes: approvedGoogleScopes(value.grantedScopes),
        ...(value.grantId ? { grantId: value.grantId } : {}),
        refreshToken: value.refreshToken,
      };
    });
  }

  #assertIds(input: {
    readonly connectionId: string;
    readonly grantId?: string;
  }): void {
    assertPattern(
      input.connectionId,
      PATTERNS.googleConnectionId,
      "Google connection identifier is invalid.",
    );
    if (input.grantId !== undefined) {
      assertPattern(
        input.grantId,
        PATTERNS.googleGrantId,
        "Google grant identifier is invalid.",
      );
    }
  }

  #key(input: { readonly connectionId: string; readonly grantId?: string }) {
    return input.grantId ?? input.connectionId;
  }
}

export class EncryptedFileMicrosoftSecretBroker implements SecretBroker {
  readonly #binding?: string;
  readonly #fetch: FetchImplementation;
  readonly #now: () => Date;
  readonly #requestTimeoutMs: number;
  readonly #vault: EncryptedFileVault;

  constructor(options: {
    readonly directory: string;
    readonly binding?: string;
    readonly encryption: SecretEncryption;
    readonly fetchImplementation?: FetchImplementation;
    readonly now?: () => Date;
    readonly requestTimeoutMs?: number;
  }) {
    this.#vault = new EncryptedFileVault({
      binding: options.binding,
      decryptErrorMessage: "Microsoft credential could not be decrypted.",
      directory: options.directory,
      encryption: options.encryption,
      missingMessage: "Microsoft credential is unavailable.",
      providerLabel: "Microsoft",
      requireBinding: false,
    });
    this.#binding = options.binding;
    this.#fetch =
      options.fetchImplementation ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => new Date());
    this.#requestTimeoutMs = validTimeout(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "Microsoft",
    );
  }

  async storeMicrosoftRefreshCredential(input: {
    readonly clientId: string;
    readonly connectionId: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
    readonly tenantId: string;
  }): Promise<void> {
    this.#assertRefreshInput(input);
    await this.#store(input.connectionId, {
      clientId: input.clientId,
      grantedScopes: [...new Set(input.grantedScopes)].sort(),
      refreshToken: input.refreshToken,
      tenantId: input.tenantId,
    });
  }

  async replaceMicrosoftRefreshCredential(
    input: {
      readonly clientId: string;
      readonly connectionId: string;
      readonly grantedScopes: readonly string[];
      readonly refreshToken: string;
      readonly tenantId: string;
    },
    persistPublicState: () => Promise<void>,
  ): Promise<void> {
    this.#assertRefreshInput(input);
    const previous = await this.#load(input.connectionId);
    await this.#store(input.connectionId, {
      clientId: input.clientId,
      grantedScopes: [...new Set(input.grantedScopes)].sort(),
      refreshToken: input.refreshToken,
      tenantId: input.tenantId,
    });
    try {
      await persistPublicState();
    } catch (error) {
      try {
        await this.#store(input.connectionId, previous);
      } catch {
        throw new SecretBrokerError(
          "Microsoft credential replacement could not be rolled back.",
          "secure_storage_unavailable",
        );
      }
      throw error;
    }
  }

  async issueMicrosoftAccessToken(input: {
    readonly connectionId: string;
    readonly requestedScopes: readonly string[];
  }): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
    const credential = await this.#load(input.connectionId);
    assertConsentedScopes(
      credential.grantedScopes,
      input.requestedScopes,
      "Microsoft",
    );
    const refreshed = await exchangeOAuthRefreshToken({
      allowRotatedRefreshToken: true,
      body: new URLSearchParams({
        client_id: credential.clientId,
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        scope: input.requestedScopes.join(" "),
      }),
      fetch: this.#fetch,
      now: this.#now,
      providerLabel: "Microsoft",
      timeoutMs: this.#requestTimeoutMs,
      url: `https://login.microsoftonline.com/${credential.tenantId}/oauth2/v2.0/token`,
    });
    if (refreshed.refreshToken) {
      await this.#store(input.connectionId, {
        ...credential,
        refreshToken: refreshed.refreshToken,
      });
    }
    return {
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt,
    };
  }

  async revokeMicrosoftCredential(connectionId: string): Promise<void> {
    assertPattern(
      connectionId,
      PATTERNS.microsoftConnectionId,
      "Microsoft connection identifier is invalid.",
    );
    await this.#vault.revoke(connectionId);
  }

  #assertRefreshInput(input: {
    readonly connectionId: string;
    readonly grantedScopes: readonly string[];
    readonly refreshToken: string;
  }): void {
    assertPattern(
      input.connectionId,
      PATTERNS.microsoftConnectionId,
      "Microsoft connection identifier is invalid.",
    );
    if (!input.refreshToken || !input.grantedScopes.length) {
      throw new SecretBrokerError(
        "Microsoft refresh credential is incomplete.",
        "token_refresh_failed",
      );
    }
  }

  async #load(connectionId: string): Promise<StoredMicrosoftCredential> {
    assertPattern(
      connectionId,
      PATTERNS.microsoftConnectionId,
      "Microsoft connection identifier is invalid.",
    );
    return this.#vault.load(connectionId, (value) => {
      if (
        typeof value.clientId !== "string" ||
        typeof value.tenantId !== "string" ||
        typeof value.refreshToken !== "string" ||
        !Array.isArray(value.grantedScopes) ||
        !value.grantedScopes.every((scope) => typeof scope === "string")
      ) {
        throw new Error("invalid credential");
      }
      if (this.#binding !== undefined && value.binding !== this.#binding) {
        throw new Error("credential binding mismatch");
      }
      return {
        ...(typeof value.binding === "string"
          ? { binding: value.binding }
          : {}),
        clientId: value.clientId,
        grantedScopes: value.grantedScopes,
        refreshToken: value.refreshToken,
        tenantId: value.tenantId,
      };
    });
  }

  async #store(
    connectionId: string,
    credential: StoredMicrosoftCredential,
  ): Promise<void> {
    await this.#vault.store(connectionId, {
      ...credential,
      ...(this.#binding !== undefined ? { binding: this.#binding } : {}),
    });
  }
}

/**
 * OS-encrypted, exact-profile/workspace-bound GitHub credential custody.
 * Access tokens are issued only to the reviewed main-process connector.
 */
export class EncryptedFileGitHubSecretBroker implements GitHubSecretBroker {
  readonly #vault: BoundEncryptedFileVault<"github">;

  constructor(options: BoundSecretBrokerOptions) {
    this.#vault = new BoundEncryptedFileVault(options, {
      provider: "github",
      providerLabel: "GitHub",
      scopeDescription: "this workspace",
    });
  }

  async storeGitHubCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly clientId?: string;
    readonly credentialKind: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }): Promise<void> {
    assertPattern(
      input.connectionId,
      PATTERNS.githubConnectionId,
      "GitHub connection identifier is invalid.",
    );
    assertSecretToken(
      input.accessToken,
      8,
      2_048,
      "GitHub credential is invalid.",
    );
    if (
      input.credentialKind !== "device_access_token" &&
      input.credentialKind !== "fine_grained_pat"
    ) {
      throw new SecretBrokerError(
        "GitHub credential type is invalid.",
        "credential_missing",
      );
    }
    await this.#vault.storeBound(input.connectionId, {
      accessToken: input.accessToken,
      ...(input.clientId ? { clientId: input.clientId } : {}),
      credentialKind: input.credentialKind,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
    });
  }

  async issueGitHubAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{
    readonly accessToken: string;
    readonly clientId?: string;
    readonly credentialKind: "device_access_token" | "fine_grained_pat";
    readonly expiresAt?: string;
    readonly refreshToken?: string;
  }> {
    assertPattern(
      input.connectionId,
      PATTERNS.githubConnectionId,
      "GitHub connection identifier is invalid.",
    );
    return this.#vault.loadBound(input.connectionId, (value) => {
      if (
        (value.credentialKind !== "device_access_token" &&
          value.credentialKind !== "fine_grained_pat") ||
        typeof value.accessToken !== "string" ||
        (value.clientId !== undefined && typeof value.clientId !== "string") ||
        (value.expiresAt !== undefined &&
          typeof value.expiresAt !== "string") ||
        (value.refreshToken !== undefined &&
          typeof value.refreshToken !== "string")
      ) {
        throw new Error("invalid GitHub credential");
      }
      assertSecretToken(
        value.accessToken,
        8,
        2_048,
        "GitHub credential is invalid.",
      );
      return {
        accessToken: value.accessToken,
        ...(value.clientId ? { clientId: value.clientId } : {}),
        credentialKind: value.credentialKind,
        ...(value.expiresAt ? { expiresAt: value.expiresAt } : {}),
        ...(value.refreshToken ? { refreshToken: value.refreshToken } : {}),
      };
    });
  }

  async revokeGitHubCredential(connectionId: string): Promise<void> {
    assertPattern(
      connectionId,
      PATTERNS.githubConnectionId,
      "GitHub connection identifier is invalid.",
    );
    await this.#vault.revoke(connectionId);
  }
}

/**
 * OS-encrypted Supabase PAT custody bound to one Teyrin workspace and project.
 * The provider token may have broader external rights, but it is issued only
 * for the exact project reference recorded in this encrypted envelope.
 */
export class EncryptedFileSupabaseSecretBroker implements SupabaseSecretBroker {
  readonly #vault: BoundTokenVault<"supabase">;

  constructor(options: BoundSecretBrokerOptions) {
    this.#vault = new BoundTokenVault(options, {
      connectionIdPattern: PATTERNS.supabaseConnectionId,
      provider: "supabase",
      providerLabel: "Supabase",
      resource: {
        errorMessage: "Supabase project reference is invalid.",
        field: "projectRef",
        pattern: PATTERNS.supabaseProjectRef,
      },
      scopeDescription: "this workspace and project",
      invalidCredentialMessage: "Supabase access credential is invalid.",
      tokenField: "accessToken",
    });
  }

  storeSupabaseCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<void> {
    return this.#vault.store(
      input.connectionId,
      input.accessToken,
      input.projectRef,
    );
  }

  async issueSupabaseAccessToken(input: {
    readonly connectionId: string;
    readonly projectRef: string;
  }): Promise<{ readonly accessToken: string }> {
    return {
      accessToken: await this.#vault.issue(
        input.connectionId,
        input.projectRef,
      ),
    };
  }

  revokeSupabaseCredential(connectionId: string): Promise<void> {
    return this.#vault.revoke(connectionId);
  }
}

/** OS-encrypted Cloudflare token custody bound to one workspace and account. */
export class EncryptedFileCloudflareSecretBroker implements CloudflareSecretBroker {
  readonly #vault: BoundTokenVault<"cloudflare">;

  constructor(options: BoundSecretBrokerOptions) {
    this.#vault = new BoundTokenVault(options, {
      connectionIdPattern: PATTERNS.cloudflareConnectionId,
      provider: "cloudflare",
      providerLabel: "Cloudflare",
      resource: {
        errorMessage: "Cloudflare account identifier is invalid.",
        field: "accountId",
        pattern: PATTERNS.cloudflareAccountId,
      },
      scopeDescription: "this workspace and account",
      invalidCredentialMessage: "Cloudflare credential is invalid.",
      tokenField: "apiToken",
    });
  }

  storeCloudflareCredential(input: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly connectionId: string;
  }): Promise<void> {
    return this.#vault.store(
      input.connectionId,
      input.apiToken,
      input.accountId,
    );
  }

  async issueCloudflareApiToken(input: {
    readonly accountId: string;
    readonly connectionId: string;
  }): Promise<{ readonly apiToken: string }> {
    return {
      apiToken: await this.#vault.issue(input.connectionId, input.accountId),
    };
  }

  revokeCloudflareCredential(connectionId: string): Promise<void> {
    return this.#vault.revoke(connectionId);
  }
}

/**
 * OS-encrypted Sentry token custody bound to one workspace and organisation.
 *
 * The organisation is part of the seal rather than a parameter, so holding a
 * connection is not enough to read a different organisation under the same
 * token.
 */
export class EncryptedFileSentrySecretBroker implements SentrySecretBroker {
  readonly #vault: BoundTokenVault<"sentry">;

  constructor(options: BoundSecretBrokerOptions) {
    this.#vault = new BoundTokenVault(options, {
      connectionIdPattern: PATTERNS.sentryConnectionId,
      provider: "sentry",
      providerLabel: "Sentry",
      resource: {
        errorMessage: "Sentry organisation slug is invalid.",
        field: "organisationSlug",
        pattern: PATTERNS.sentryOrganisationSlug,
      },
      scopeDescription: "this workspace and organisation",
      invalidCredentialMessage: "Sentry credential is invalid.",
      tokenField: "accessToken",
    });
  }

  storeSentryCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<void> {
    return this.#vault.store(
      input.connectionId,
      input.accessToken,
      input.organisationSlug,
    );
  }

  async issueSentryAccessToken(input: {
    readonly connectionId: string;
    readonly organisationSlug: string;
  }): Promise<{ readonly accessToken: string }> {
    return {
      accessToken: await this.#vault.issue(
        input.connectionId,
        input.organisationSlug,
      ),
    };
  }

  revokeSentryCredential(connectionId: string): Promise<void> {
    return this.#vault.revoke(connectionId);
  }
}

/**
 * OS-encrypted Notion token custody bound to one workspace.
 *
 * Unlike the other developer providers there is no second resource in the seal,
 * because a Notion OAuth token is already issued against the exact workspace
 * and page roots the user authorised; the binding is what keeps it from
 * crossing Teyrin workspaces.
 */
export class EncryptedFileNotionSecretBroker implements NotionSecretBroker {
  readonly #vault: BoundTokenVault<"notion">;

  constructor(options: BoundSecretBrokerOptions) {
    this.#vault = new BoundTokenVault(options, {
      connectionIdPattern: PATTERNS.notionConnectionId,
      provider: "notion",
      providerLabel: "Notion",
      scopeDescription: "this workspace",
      invalidCredentialMessage: "Notion credential is invalid.",
      tokenField: "accessToken",
    });
  }

  storeNotionCredential(input: {
    readonly accessToken: string;
    readonly connectionId: string;
  }): Promise<void> {
    return this.#vault.store(input.connectionId, input.accessToken);
  }

  async issueNotionAccessToken(input: {
    readonly connectionId: string;
  }): Promise<{ readonly accessToken: string }> {
    return { accessToken: await this.#vault.issue(input.connectionId) };
  }

  revokeNotionCredential(connectionId: string): Promise<void> {
    return this.#vault.revoke(connectionId);
  }
}

async function exchangeOAuthRefreshToken(input: {
  readonly allowRotatedRefreshToken?: boolean;
  readonly body: URLSearchParams;
  readonly fetch: FetchImplementation;
  readonly now: () => Date;
  readonly providerLabel: string;
  readonly timeoutMs: number;
  readonly url: string;
}): Promise<{
  readonly accessToken: string;
  readonly expiresAt: string;
  readonly refreshToken?: string;
}> {
  const value = await withRequestDeadline(
    input.timeoutMs,
    input.providerLabel,
    async (signal) => {
      const response = await input.fetch(input.url, {
        body: input.body.toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        throw new SecretBrokerError(
          `${input.providerLabel} credential requires reauthorisation.`,
          "token_refresh_failed",
        );
      }
      return boundedJson(
        response,
        MAX_TOKEN_RESPONSE_BYTES,
        signal,
        input.providerLabel,
      );
    },
  );
  if (
    !isRecord(value) ||
    typeof value.access_token !== "string" ||
    !value.access_token ||
    typeof value.expires_in !== "number" ||
    value.expires_in <= 0 ||
    (input.allowRotatedRefreshToken &&
      value.refresh_token !== undefined &&
      typeof value.refresh_token !== "string")
  ) {
    throw new SecretBrokerError(
      `${input.providerLabel} token refresh response is invalid.`,
      "token_refresh_failed",
    );
  }
  return {
    accessToken: value.access_token,
    expiresAt: new Date(
      input.now().getTime() + Math.max(1, value.expires_in - 60) * 1_000,
    ).toISOString(),
    ...(input.allowRotatedRefreshToken &&
    typeof value.refresh_token === "string" &&
    value.refresh_token
      ? { refreshToken: value.refresh_token }
      : {}),
  };
}

function assertPattern(value: string, pattern: RegExp, message: string): void {
  if (!pattern.test(value)) {
    throw new SecretBrokerError(message, "credential_missing");
  }
}

function assertSecretToken(
  value: string,
  minLength: number,
  maxLength: number,
  message: string,
): void {
  if (
    typeof value !== "string" ||
    value.length < minLength ||
    value.length > maxLength ||
    /\s/u.test(value)
  ) {
    throw new SecretBrokerError(message, "credential_missing");
  }
}

function approvedGoogleScopes(value: readonly unknown[]): readonly string[] {
  if (value.length === 0 || value.length > GOOGLE_APPROVED_SCOPES.size) {
    throw new SecretBrokerError(
      "Google credential scopes are invalid.",
      "consent_required",
    );
  }
  const uniqueScopes: string[] = [];
  for (const scope of new Set(value)) {
    if (typeof scope !== "string" || !GOOGLE_APPROVED_SCOPES.has(scope)) {
      throw new SecretBrokerError(
        "Google credential contains an unapproved scope.",
        "consent_required",
      );
    }
    uniqueScopes.push(scope);
  }
  return uniqueScopes.sort();
}

function assertConsentedScopes(
  grantedScopes: readonly string[],
  requestedScopes: readonly string[],
  providerLabel: string,
): void {
  for (const requested of requestedScopes) {
    if (!grantedScopes.includes(requested)) {
      throw new SecretBrokerError(
        `Requested ${providerLabel} scope was not previously consented.`,
        "consent_required",
      );
    }
  }
}

async function withRequestDeadline<T>(
  timeoutMs: number,
  providerLabel: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new SecretBrokerError(
        `${providerLabel} token refresh timed out.`,
        "token_refresh_failed",
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function boundedJson(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
  providerLabel: string,
): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new SecretBrokerError(
      `${providerLabel} token refresh response is too large.`,
      "token_refresh_failed",
    );
  }
  if (!response.body) {
    throw new SecretBrokerError(
      `${providerLabel} token refresh response is unavailable.`,
      "token_refresh_failed",
    );
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await readWithSignal(reader, signal, providerLabel);
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new SecretBrokerError(
          `${providerLabel} token refresh response is too large.`,
          "token_refresh_failed",
        );
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
    ) as unknown;
  } catch {
    throw new SecretBrokerError(
      `${providerLabel} token refresh response is invalid.`,
      "token_refresh_failed",
    );
  }
}

async function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  providerLabel: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    await reader.cancel();
    throw new Error(`${providerLabel} token refresh aborted.`);
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      void reader.cancel();
      reject(new Error(`${providerLabel} token refresh aborted.`));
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

function validTimeout(value: number, providerLabel: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw new SecretBrokerError(
      `${providerLabel} token refresh timeout is invalid.`,
      "secure_storage_unavailable",
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}
