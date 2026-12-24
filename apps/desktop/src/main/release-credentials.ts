import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { SecretEncryption } from "@teyrin/secret-broker" with {
  "resolution-mode": "import",
};

/*
 * Store credentials for build and release management.
 *
 * Google Play service-account keys and App Store Connect API keys are encrypted
 * with the operating system's secure storage before they touch disk, decrypted
 * only inside main for one call, and never returned by `status()`, an approval
 * card, a tool result or an error. A release profile only ever references the
 * provider name, never the key itself.
 */

export type ReleaseCredentialProviderV1 = "app_store_connect" | "google_play";

export interface ReleaseCredentialStatusV1 {
  readonly appStoreConnect: {
    readonly allowedProjectIds?: readonly string[];
    readonly configured: boolean;
    readonly fingerprint?: string;
    readonly issuerId?: string;
    readonly keyId?: string;
    readonly updatedAt?: string;
  };
  readonly googlePlay: {
    readonly allowedProjectIds?: readonly string[];
    readonly clientEmail?: string;
    readonly configured: boolean;
    readonly fingerprint?: string;
    readonly updatedAt?: string;
  };
}

export interface GooglePlayServiceAccountV1 {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
}

export interface AppStoreConnectKeyV1 {
  readonly issuerId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
}

interface StoredCredential {
  readonly allowedProjectIds?: readonly string[];
  readonly fingerprint?: string;
  readonly provider: ReleaseCredentialProviderV1;
  readonly secret: Record<string, string>;
  readonly updatedAt: string;
}

interface Envelope {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

const FILE_NAMES: Readonly<Record<ReleaseCredentialProviderV1, string>> = {
  app_store_connect: "release-app-store-connect.credential.json",
  google_play: "release-google-play.credential.json",
};

const LABELS: Readonly<Record<ReleaseCredentialProviderV1, string>> = {
  app_store_connect: "App Store Connect",
  google_play: "Google Play",
};

export class ReleaseCredentials {
  readonly #directory: string;
  readonly #encryption: SecretEncryption;
  readonly #now: () => Date;

  public constructor(options: {
    readonly directory: string;
    readonly encryption: SecretEncryption;
    readonly now?: () => Date;
  }) {
    this.#directory = options.directory;
    this.#encryption = options.encryption;
    this.#now = options.now ?? (() => new Date());
  }

  public saveGooglePlay(input: {
    readonly allowedProjectIds?: readonly string[];
    readonly clientEmail: string;
    readonly privateKeyPem: string;
  }): ReleaseCredentialStatusV1 {
    const clientEmail = validEmail(
      input.clientEmail,
      "Google service-account email",
    );
    const privateKeyPem = validPrivateKey(input.privateKeyPem);
    const allowedProjectIds = validProjectIds(input.allowedProjectIds);
    this.#save(
      "google_play",
      { clientEmail, privateKeyPem },
      allowedProjectIds,
    );
    return this.status();
  }

  public saveAppStoreConnect(input: {
    readonly allowedProjectIds?: readonly string[];
    readonly issuerId: string;
    readonly keyId: string;
    readonly privateKeyPem: string;
  }): ReleaseCredentialStatusV1 {
    const issuerId = validAppleIssuerId(input.issuerId);
    const keyId = validAppleKeyId(input.keyId);
    const privateKeyPem = validPrivateKey(input.privateKeyPem);
    const allowedProjectIds = validProjectIds(input.allowedProjectIds);
    this.#save(
      "app_store_connect",
      { issuerId, keyId, privateKeyPem },
      allowedProjectIds,
    );
    return this.status();
  }

  public remove(provider: unknown): ReleaseCredentialStatusV1 {
    const target = requireProvider(provider);
    rmSync(this.#path(target), { force: true });
    return this.status();
  }

  public status(): ReleaseCredentialStatusV1 {
    const google = this.#read("google_play");
    const apple = this.#read("app_store_connect");
    return {
      appStoreConnect: {
        ...(apple?.allowedProjectIds
          ? { allowedProjectIds: apple.allowedProjectIds }
          : {}),
        configured: apple !== undefined,
        ...(apple?.fingerprint ? { fingerprint: apple.fingerprint } : {}),
        ...(apple?.secret["issuerId"]
          ? { issuerId: apple.secret["issuerId"] }
          : {}),
        ...(apple?.secret["keyId"] ? { keyId: apple.secret["keyId"] } : {}),
        ...(apple ? { updatedAt: apple.updatedAt } : {}),
      },
      googlePlay: {
        ...(google?.allowedProjectIds
          ? { allowedProjectIds: google.allowedProjectIds }
          : {}),
        configured: google !== undefined,
        ...(google?.fingerprint ? { fingerprint: google.fingerprint } : {}),
        ...(google?.secret["clientEmail"]
          ? { clientEmail: google.secret["clientEmail"] }
          : {}),
        ...(google ? { updatedAt: google.updatedAt } : {}),
      },
    };
  }

  /** Runs one operation with the decrypted Google key; main only. */
  public async withGooglePlay<T>(
    operation: (serviceAccount: GooglePlayServiceAccountV1) => Promise<T>,
    options?: { readonly projectId?: string },
  ): Promise<T> {
    const credential = this.#require("google_play", options?.projectId);
    const clientEmail = credential.secret["clientEmail"];
    const privateKeyPem = credential.secret["privateKeyPem"];
    if (!clientEmail || !privateKeyPem) {
      throw new TypeError(
        "The Google Play key is incomplete. Add it again in Settings.",
      );
    }
    return redactingRun([privateKeyPem], () =>
      operation({ clientEmail, privateKeyPem }),
    );
  }

  /** Runs one operation with the decrypted App Store Connect key; main only. */
  public async withAppStoreConnect<T>(
    operation: (credential: AppStoreConnectKeyV1) => Promise<T>,
    options?: { readonly projectId?: string },
  ): Promise<T> {
    const credential = this.#require("app_store_connect", options?.projectId);
    const issuerId = credential.secret["issuerId"];
    const keyId = credential.secret["keyId"];
    const privateKeyPem = credential.secret["privateKeyPem"];
    if (!issuerId || !keyId || !privateKeyPem) {
      throw new TypeError(
        "The App Store Connect key is incomplete. Add it again in Settings.",
      );
    }
    return redactingRun([privateKeyPem, issuerId, keyId], () =>
      operation({ issuerId, keyId, privateKeyPem }),
    );
  }

  #path(provider: ReleaseCredentialProviderV1): string {
    return join(this.#directory, FILE_NAMES[provider]);
  }

  #save(
    provider: ReleaseCredentialProviderV1,
    secret: Record<string, string>,
    allowedProjectIds?: readonly string[],
  ): void {
    if (!this.#encryption.available()) {
      throw new TypeError(
        "Secure storage is unavailable, so the key was not saved.",
      );
    }
    const fingerprint = credentialFingerprint(provider, secret);
    const credential: StoredCredential = {
      ...(allowedProjectIds && allowedProjectIds.length > 0
        ? { allowedProjectIds }
        : {}),
      fingerprint,
      provider,
      secret,
      updatedAt: this.#now().toISOString(),
    };
    const envelope: Envelope = {
      algorithm: "os-secure-storage",
      ciphertext: this.#encryption
        .encrypt(JSON.stringify(credential))
        .toString("base64"),
      version: 1,
    };
    mkdirSync(this.#directory, { mode: 0o700, recursive: true });
    const target = this.#path(provider);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(envelope), { mode: 0o600 });
      renameSync(temporary, target);
    } catch {
      rmSync(temporary, { force: true });
      throw new TypeError(`${LABELS[provider]} key could not be saved.`);
    }
  }

  #read(provider: ReleaseCredentialProviderV1): StoredCredential | undefined {
    const path = this.#path(provider);
    if (!existsSync(path) || !this.#encryption.available()) return undefined;
    try {
      const envelope = JSON.parse(
        readFileSync(path, "utf8"),
      ) as Partial<Envelope>;
      if (
        envelope.version !== 1 ||
        envelope.algorithm !== "os-secure-storage" ||
        typeof envelope.ciphertext !== "string"
      ) {
        return undefined;
      }
      const value = JSON.parse(
        this.#encryption.decrypt(Buffer.from(envelope.ciphertext, "base64")),
      ) as Partial<StoredCredential>;
      if (
        value.provider !== provider ||
        typeof value.updatedAt !== "string" ||
        typeof value.secret !== "object" ||
        value.secret === null
      ) {
        return undefined;
      }
      const allowedProjectIds = Array.isArray(value.allowedProjectIds)
        ? value.allowedProjectIds.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : undefined;
      return {
        ...(allowedProjectIds && allowedProjectIds.length > 0
          ? { allowedProjectIds }
          : {}),
        fingerprint:
          typeof value.fingerprint === "string"
            ? value.fingerprint
            : credentialFingerprint(provider, value.secret),
        provider,
        secret: value.secret,
        updatedAt: value.updatedAt,
      };
    } catch {
      return undefined;
    }
  }

  #require(
    provider: ReleaseCredentialProviderV1,
    projectId?: string,
  ): StoredCredential {
    const credential = this.#read(provider);
    if (!credential) {
      throw new TypeError(
        `${LABELS[provider]} is not connected. Add its API key in Settings first.`,
      );
    }
    if (
      credential.allowedProjectIds &&
      credential.allowedProjectIds.length > 0
    ) {
      if (!projectId || !credential.allowedProjectIds.includes(projectId)) {
        throw new TypeError(
          `The stored ${LABELS[provider]} credential is not authorised for project ${projectId ?? "(unknown)"}.`,
        );
      }
    }
    return credential;
  }
}

function requireProvider(value: unknown): ReleaseCredentialProviderV1 {
  if (value !== "google_play" && value !== "app_store_connect") {
    throw new TypeError("Unsupported release credential provider.");
  }
  return value;
}

function validEmail(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length < 5 ||
    value.trim().length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim())
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value.trim();
}

function validAppleKeyId(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("App Store Connect key id is invalid.");
  }
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]{6,32}$/u.test(trimmed)) {
    throw new TypeError(
      "App Store Connect key id must contain only letters, digits, underscores or hyphens (6-32 characters).",
    );
  }
  return trimmed;
}

function validAppleIssuerId(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("App Store Connect issuer id is invalid.");
  }
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/u.test(trimmed)) {
    throw new TypeError("App Store Connect issuer id is invalid.");
  }
  return trimmed;
}

function validProjectIds(
  value: readonly string[] | undefined,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const cleaned = [
    ...new Set(
      value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => /^[A-Za-z0-9._:-]{1,128}$/u.test(entry)),
    ),
  ].sort();
  return cleaned.length > 0 ? cleaned : undefined;
}

function credentialFingerprint(
  provider: ReleaseCredentialProviderV1,
  secret: Record<string, string>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        provider,
        keys: Object.keys(secret)
          .sort()
          .map((key) => [key, secret[key]]),
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

function validPrivateKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 100 ||
    value.length > 20_000 ||
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value) ||
    !/-----END [A-Z ]*PRIVATE KEY-----/u.test(value)
  ) {
    throw new TypeError(
      "The private key looks invalid. Paste the whole PEM key, including the BEGIN and END lines.",
    );
  }
  return value.trim();
}

export function redactReleaseErrorText(
  message: string,
  secrets: readonly string[] = [],
): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  return clean
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
      "[redacted-private-key]",
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/gu, "[redacted-private-key]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
      "[redacted-jwt]",
    )
    .replace(/"access_token"\s*:\s*"[^"]+"/giu, '"access_token":"[redacted]"')
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

async function redactingRun<T>(
  secrets: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const message =
      error instanceof Error && error.message
        ? error.message
        : "The store refused the request.";
    const clean = redactReleaseErrorText(message, secrets);
    const redacted = new Error(clean);
    redacted.name = error instanceof Error ? error.name : "Error";
    throw redacted;
  }
}
