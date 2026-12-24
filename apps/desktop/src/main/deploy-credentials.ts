import { randomUUID } from "node:crypto";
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
 * Vercel and Netlify access tokens for the app and website deploy tools.
 *
 * Rule 1: a token is encrypted with the operating system's secure storage
 * (Electron `safeStorage`, the same `SecretEncryption` the secret broker
 * uses) before it touches the disk, is decrypted only inside main for one
 * deploy call, and is never returned by `status()`, an error or a log line.
 * If secure storage is unavailable nothing is saved.
 */

export type DeployProviderV1 = "netlify" | "vercel";

/** What the settings screen may show. It never carries a token. */
export interface DeployTargetStatusV1 {
  readonly netlify: {
    readonly configured: boolean;
    readonly updatedAt?: string;
  };
  readonly vercel: {
    readonly configured: boolean;
    readonly teamId?: string;
    readonly updatedAt?: string;
  };
}

export class DeployCredentialsError extends Error {
  public constructor(
    message: string,
    public readonly code:
      | "credential_missing"
      | "invalid_credential"
      | "secure_storage_unavailable",
  ) {
    super(message);
    this.name = "DeployCredentialsError";
  }
}

interface StoredCredential {
  readonly teamId?: string;
  readonly token: string;
  readonly updatedAt: string;
}

interface Envelope {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

const FILE_NAMES: Readonly<Record<DeployProviderV1, string>> = {
  netlify: "deploy-netlify.credential.json",
  vercel: "deploy-vercel.credential.json",
};
const LABELS: Readonly<Record<DeployProviderV1, string>> = {
  netlify: "Netlify",
  vercel: "Vercel",
};

export class DeployCredentials {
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

  public saveVercel(input: {
    readonly teamId?: string;
    readonly token: string;
  }): void {
    const teamId = optionalTeamId(input.teamId);
    this.#save("vercel", {
      ...(teamId ? { teamId } : {}),
      token: validToken(input.token, "Vercel"),
      updatedAt: this.#now().toISOString(),
    });
  }

  public saveNetlify(input: { readonly token: string }): void {
    this.#save("netlify", {
      token: validToken(input.token, "Netlify"),
      updatedAt: this.#now().toISOString(),
    });
  }

  public removeVercel(): void {
    this.#remove("vercel");
  }

  public removeNetlify(): void {
    this.#remove("netlify");
  }

  /** Runs one operation with the decrypted token; main only. */
  public async withVercelToken<T>(
    operation: (
      token: string,
      options: { readonly teamId?: string },
    ) => Promise<T>,
  ): Promise<T> {
    const credential = this.#require("vercel");
    return redactingRun(credential.token, () =>
      operation(credential.token, {
        ...(credential.teamId ? { teamId: credential.teamId } : {}),
      }),
    );
  }

  public async withNetlifyToken<T>(
    operation: (token: string) => Promise<T>,
  ): Promise<T> {
    const credential = this.#require("netlify");
    return redactingRun(credential.token, () => operation(credential.token));
  }

  /** Whether each target is set up. Never returns a token. */
  public status(): DeployTargetStatusV1 {
    const vercel = this.#read("vercel");
    const netlify = this.#read("netlify");
    return {
      netlify: {
        configured: netlify !== undefined,
        ...(netlify ? { updatedAt: netlify.updatedAt } : {}),
      },
      vercel: {
        configured: vercel !== undefined,
        ...(vercel?.teamId ? { teamId: vercel.teamId } : {}),
        ...(vercel ? { updatedAt: vercel.updatedAt } : {}),
      },
    };
  }

  #path(provider: DeployProviderV1): string {
    return join(this.#directory, FILE_NAMES[provider]);
  }

  #save(provider: DeployProviderV1, credential: StoredCredential): void {
    if (!this.#encryption.available()) {
      throw new DeployCredentialsError(
        "Secure storage is unavailable, so the token was not saved.",
        "secure_storage_unavailable",
      );
    }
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
      throw new DeployCredentialsError(
        `${LABELS[provider]} credential could not be saved.`,
        "secure_storage_unavailable",
      );
    }
  }

  #remove(provider: DeployProviderV1): void {
    rmSync(this.#path(provider), { force: true });
  }

  /** A damaged or undecryptable file counts as "not connected". */
  #read(provider: DeployProviderV1): StoredCredential | undefined {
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
        typeof value.token !== "string" ||
        typeof value.updatedAt !== "string"
      ) {
        return undefined;
      }
      return {
        ...(typeof value.teamId === "string" ? { teamId: value.teamId } : {}),
        token: value.token,
        updatedAt: value.updatedAt,
      };
    } catch {
      return undefined;
    }
  }

  #require(provider: DeployProviderV1): StoredCredential {
    const credential = this.#read(provider);
    if (!credential) {
      throw new DeployCredentialsError(
        `${LABELS[provider]} is not connected. Add its access token in Settings first.`,
        "credential_missing",
      );
    }
    return credential;
  }
}

/** Runs `run`; if it fails, the error can never carry the token. */
async function redactingRun<T>(
  token: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw redactSecret(error, token);
  }
}

/** The same error text with the secret (and any bearer value) removed. */
export function redactSecret(error: unknown, ...secrets: string[]): Error {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "The service refused the request.";
  let clean = message;
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join("[redacted]");
  }
  clean = clean.replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
  if (clean === message && error instanceof Error) return error;
  const redacted = new Error(clean);
  redacted.name = error instanceof Error ? error.name : "Error";
  return redacted;
}

function validToken(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length < 8 ||
    value.trim().length > 4_096 ||
    /[\s\p{C}]/u.test(value.trim())
  ) {
    throw new DeployCredentialsError(
      `The ${label} token looks invalid. Paste the whole access token with no spaces.`,
      "invalid_credential",
    );
  }
  return value.trim();
}

function optionalTeamId(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const teamId = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(teamId)) {
    throw new DeployCredentialsError(
      "The Vercel team id looks invalid.",
      "invalid_credential",
    );
  }
  return teamId;
}
