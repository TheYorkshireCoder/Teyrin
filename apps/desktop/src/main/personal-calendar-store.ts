import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { SecretEncryption } from "@teyrin/secret-broker" with {
  "resolution-mode": "import",
};

export type PersonalCalendarProviderV1 =
  "caldav" | "google_ics" | "icloud_caldav" | "ics_url" | "outlook_ics";

export interface PersonalCalendarAccountViewV1 {
  readonly color?: string;
  readonly createdAt: string;
  readonly email?: string;
  readonly id: string;
  readonly label: string;
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly provider: PersonalCalendarProviderV1;
  readonly status: "connected" | "error";
}

export interface PersonalCalendarCredentialsV1 {
  readonly color?: string;
  readonly email?: string;
  readonly id: string;
  readonly label: string;
  readonly password?: string;
  readonly provider: PersonalCalendarProviderV1;
  readonly url: string;
  readonly username?: string;
}

export interface PersonalCalendarInputV1 {
  readonly color?: string;
  readonly email?: string;
  readonly id?: string;
  readonly label: string;
  readonly password?: string;
  readonly provider: PersonalCalendarProviderV1;
  readonly url?: string;
  readonly username?: string;
}

export interface PersonalCalendarStoreOptionsV1 {
  readonly allowPrivateHosts?: boolean;
  readonly directory: string;
  readonly encryption: SecretEncryption;
  readonly now?: () => Date;
}

export class PersonalCalendarStoreError extends Error {
  constructor(
    message: string,
    readonly code:
      | "account_not_found"
      | "invalid_account"
      | "invalid_url"
      | "secure_storage_unavailable"
      | "storage_corrupted",
  ) {
    super(message);
    this.name = "PersonalCalendarStoreError";
  }
}

interface StoredCalendarRecordV1 {
  readonly color?: string;
  readonly createdAt: string;
  readonly email?: string;
  readonly id: string;
  readonly label: string;
  readonly lastError?: string;
  readonly lastSyncedAt?: string;
  readonly password?: string;
  readonly provider: PersonalCalendarProviderV1;
  readonly status: "connected" | "error";
  readonly url: string;
  readonly username?: string;
}

interface StoredPayloadV1 {
  readonly calendars: readonly StoredCalendarRecordV1[];
  readonly version: 1;
}

interface EncryptedEnvelopeV1 {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

const STORE_FILENAME = "personal-calendars.v1.enc";

const PROVIDERS = new Set<PersonalCalendarProviderV1>([
  "google_ics",
  "outlook_ics",
  "icloud_caldav",
  "caldav",
  "ics_url",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Redacts private ICS URLs, passwords, and base64-encoded credentials from
 * logs and error strings (Security Rule 1).
 */
export function redactCalendarSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join("[REDACTED]");
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    if (b64.length >= 4) {
      result = result.split(b64).join("[REDACTED]");
    }
  }
  return result;
}

/**
 * Validates a calendar ICS or CalDAV URL.
 * Requires HTTPS and blocks localhost, loopback, link-local, RFC1918, and
 * internal SSRF targets unless `allowPrivateHosts` is explicitly set in tests.
 */
export function assertSafeCalendarUrl(
  rawUrl: string,
  options?: { readonly allowPrivateHosts?: boolean },
): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new PersonalCalendarStoreError(
      "A calendar URL is required.",
      "invalid_url",
    );
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 2048 || /[\r\n\0]/u.test(trimmed)) {
    throw new PersonalCalendarStoreError(
      "Calendar URL is invalid.",
      "invalid_url",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PersonalCalendarStoreError(
      "Calendar URL could not be parsed.",
      "invalid_url",
    );
  }

  if (parsed.protocol !== "https:") {
    throw new PersonalCalendarStoreError(
      "Calendar URL must use HTTPS.",
      "invalid_url",
    );
  }

  const host = parsed.hostname.trim().toLowerCase();
  if (!host) {
    throw new PersonalCalendarStoreError(
      "Calendar URL must include a hostname.",
      "invalid_url",
    );
  }

  if (options?.allowPrivateHosts) {
    return parsed.toString();
  }

  const unbracketed =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

  if (unbracketed.includes(":")) {
    if (isPrivateIpv6(unbracketed)) {
      throw new PersonalCalendarStoreError(
        `Refusing private or loopback calendar host: ${host}`,
        "invalid_url",
      );
    }
    return parsed.toString();
  }

  if (
    unbracketed === "localhost" ||
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal") ||
    unbracketed.endsWith(".localdomain")
  ) {
    throw new PersonalCalendarStoreError(
      `Refusing private or loopback calendar host: ${host}`,
      "invalid_url",
    );
  }

  if (/^(?:\d+|0x[0-9a-f]+)$/u.test(unbracketed)) {
    throw new PersonalCalendarStoreError(
      `Refusing numeric IP calendar host: ${host}`,
      "invalid_url",
    );
  }

  const labels = unbracketed.split(".");
  if (
    labels.length === 4 &&
    labels.every((part) => /^(?:\d+|0x[0-9a-f]+)$/u.test(part))
  ) {
    const octets = labels.map((part) => parseIpv4Octet(part));
    if (octets.some((o) => o === undefined)) {
      throw new PersonalCalendarStoreError(
        `Refusing malformed IPv4 calendar host: ${host}`,
        "invalid_url",
      );
    }
    const [a, b] = octets as [number, number, number, number];
    if (isPrivateIpv4(a, b)) {
      throw new PersonalCalendarStoreError(
        `Refusing private or loopback calendar host: ${host}`,
        "invalid_url",
      );
    }
    return parsed.toString();
  }

  if (labels.length < 2) {
    throw new PersonalCalendarStoreError(
      `Calendar host must be a fully qualified domain name: ${host}`,
      "invalid_url",
    );
  }

  return parsed.toString();
}

function parseIpv4Octet(part: string): number | undefined {
  if (part.startsWith("0x") || (part.length > 1 && part.startsWith("0"))) {
    return undefined;
  }
  const value = Number(part);
  if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
  return value;
}

function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(addr: string): boolean {
  const lower = addr.toLowerCase();
  if (
    lower === "::1" ||
    lower === "::" ||
    lower === "0:0:0:0:0:0:0:1" ||
    lower === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  if (
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("ff")
  ) {
    return true;
  }
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice("::ffff:".length);
    const parts = mapped.split(".");
    if (parts.length === 4) {
      const octets = parts.map((p) => parseIpv4Octet(p));
      if (octets.some((o) => o === undefined)) return true;
      return isPrivateIpv4(octets[0]!, octets[1]!);
    }
    return true;
  }
  return false;
}

function toPublicView(
  record: StoredCalendarRecordV1,
): PersonalCalendarAccountViewV1 {
  return {
    ...(record.color !== undefined ? { color: record.color } : {}),
    createdAt: record.createdAt,
    ...(record.email !== undefined ? { email: record.email } : {}),
    id: record.id,
    label: record.label,
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    ...(record.lastSyncedAt !== undefined
      ? { lastSyncedAt: record.lastSyncedAt }
      : {}),
    provider: record.provider,
    status: record.status,
  };
}

function toCredentials(
  record: StoredCalendarRecordV1,
): PersonalCalendarCredentialsV1 {
  return {
    ...(record.color !== undefined ? { color: record.color } : {}),
    ...(record.email !== undefined ? { email: record.email } : {}),
    id: record.id,
    label: record.label,
    ...(record.password !== undefined ? { password: record.password } : {}),
    provider: record.provider,
    url: record.url,
    ...(record.username !== undefined ? { username: record.username } : {}),
  };
}

/**
 * Encrypted multi-account calendar store (ICS / CalDAV / Google / Outlook / iCloud).
 * Persists private ICS URLs and CalDAV passwords encrypted at rest and never
 * returns raw URLs or passwords to the renderer or model (Security Rule 1).
 */
export class PersonalCalendarStore {
  readonly #allowPrivateHosts: boolean;
  readonly #directory: string;
  readonly #encryption: SecretEncryption;
  readonly #now: () => Date;

  constructor(options: PersonalCalendarStoreOptionsV1) {
    if (!options.directory || !options.directory.trim()) {
      throw new PersonalCalendarStoreError(
        "Personal calendar store directory is required.",
        "secure_storage_unavailable",
      );
    }
    this.#allowPrivateHosts = options.allowPrivateHosts ?? false;
    this.#directory = options.directory;
    this.#encryption = options.encryption;
    this.#now = options.now ?? (() => new Date());
    this.#requireEncryption();
  }

  list(): readonly PersonalCalendarAccountViewV1[] {
    return this.#loadRecords().map(toPublicView);
  }

  findAccount(query: string): PersonalCalendarAccountViewV1 | undefined {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const records = this.#loadRecords();
    const byId = records.find((record) => record.id === trimmed);
    if (byId) return toPublicView(byId);
    const lower = trimmed.toLowerCase();
    const byLabel = records.find(
      (record) => record.label.toLowerCase() === lower,
    );
    if (byLabel) return toPublicView(byLabel);
    const byEmail = records.find(
      (record) => record.email && record.email.toLowerCase() === lower,
    );
    return byEmail ? toPublicView(byEmail) : undefined;
  }

  addOrUpdate(input: PersonalCalendarInputV1): PersonalCalendarAccountViewV1 {
    if (!PROVIDERS.has(input.provider)) {
      throw new PersonalCalendarStoreError(
        `Unsupported calendar provider: ${String(input.provider)}`,
        "invalid_account",
      );
    }
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 120 || /[\r\n\0]/u.test(label)) {
      throw new PersonalCalendarStoreError(
        "A valid calendar label is required.",
        "invalid_account",
      );
    }

    const records = [...this.#loadRecords()];
    const existingIndex = input.id
      ? records.findIndex((record) => record.id === input.id)
      : -1;
    const existing = existingIndex >= 0 ? records[existingIndex] : undefined;

    const rawUrl = input.url?.trim() || existing?.url;
    if (!rawUrl) {
      throw new PersonalCalendarStoreError(
        "A calendar ICS or CalDAV HTTPS URL is required.",
        "invalid_url",
      );
    }
    const safeUrl = assertSafeCalendarUrl(rawUrl, {
      allowPrivateHosts: this.#allowPrivateHosts,
    });

    const email = input.email?.trim() || existing?.email;
    if (
      email !== undefined &&
      (email.length > 320 || /[\r\n\0]/u.test(email))
    ) {
      throw new PersonalCalendarStoreError(
        "Calendar email contains invalid characters.",
        "invalid_account",
      );
    }

    const color = input.color?.trim() || existing?.color;
    const username = input.username?.trim() || existing?.username;
    const password =
      input.password !== undefined && input.password.length > 0
        ? input.password
        : existing?.password;

    if (password && /[\r\n\0]/u.test(password)) {
      throw new PersonalCalendarStoreError(
        "Calendar password contains invalid characters.",
        "invalid_account",
      );
    }

    const nextRecord: StoredCalendarRecordV1 = {
      ...(color ? { color: color.slice(0, 32) } : {}),
      createdAt: existing?.createdAt ?? this.#now().toISOString(),
      ...(email ? { email } : {}),
      id:
        existing?.id ?? input.id?.trim() ?? `pcal_${randomUUID().slice(0, 12)}`,
      label,
      ...(existing?.lastSyncedAt !== undefined
        ? { lastSyncedAt: existing.lastSyncedAt }
        : {}),
      ...(password !== undefined ? { password } : {}),
      provider: input.provider,
      status: existing?.status ?? "connected",
      url: safeUrl,
      ...(username ? { username: username.slice(0, 320) } : {}),
    };

    if (existingIndex >= 0) {
      records[existingIndex] = nextRecord;
    } else {
      records.push(nextRecord);
    }
    this.#saveRecords(records);
    return toPublicView(nextRecord);
  }

  remove(accountId: string): readonly PersonalCalendarAccountViewV1[] {
    const records = this.#loadRecords();
    const filtered = records.filter((record) => record.id !== accountId);
    if (filtered.length !== records.length) {
      this.#saveRecords(filtered);
    }
    return filtered.map(toPublicView);
  }

  markSynced(
    accountId: string,
    ok: boolean,
    error?: string,
  ): PersonalCalendarAccountViewV1 | undefined {
    const records = [...this.#loadRecords()];
    const index = records.findIndex((record) => record.id === accountId);
    if (index < 0) return undefined;
    const current = records[index]!;
    const updated: StoredCalendarRecordV1 = ok
      ? {
          ...(current.color !== undefined ? { color: current.color } : {}),
          createdAt: current.createdAt,
          ...(current.email !== undefined ? { email: current.email } : {}),
          id: current.id,
          label: current.label,
          lastSyncedAt: this.#now().toISOString(),
          ...(current.password !== undefined
            ? { password: current.password }
            : {}),
          provider: current.provider,
          status: "connected",
          url: current.url,
          ...(current.username !== undefined
            ? { username: current.username }
            : {}),
        }
      : {
          ...(current.color !== undefined ? { color: current.color } : {}),
          createdAt: current.createdAt,
          ...(current.email !== undefined ? { email: current.email } : {}),
          id: current.id,
          label: current.label,
          lastError: redactCalendarSecrets(
            (error?.trim() || "Calendar sync failed.").slice(0, 300),
            [current.url, current.password],
          ),
          ...(current.lastSyncedAt !== undefined
            ? { lastSyncedAt: current.lastSyncedAt }
            : {}),
          ...(current.password !== undefined
            ? { password: current.password }
            : {}),
          provider: current.provider,
          status: "error",
          url: current.url,
          ...(current.username !== undefined
            ? { username: current.username }
            : {}),
        };
    records[index] = updated;
    this.#saveRecords(records);
    return toPublicView(updated);
  }

  async withCredentials<T>(
    accountId: string,
    op: (creds: PersonalCalendarCredentialsV1) => Promise<T>,
  ): Promise<T> {
    const records = this.#loadRecords();
    const record = records.find((item) => item.id === accountId);
    if (!record) {
      throw new PersonalCalendarStoreError(
        `Personal calendar not found: ${accountId}`,
        "account_not_found",
      );
    }
    const creds = toCredentials(record);
    try {
      return await op(creds);
    } catch (error) {
      if (error instanceof Error) {
        const redacted = redactCalendarSecrets(error.message, [
          creds.url,
          creds.password,
        ]);
        if (redacted !== error.message) {
          const sanitized = new Error(redacted);
          sanitized.name = error.name;
          throw sanitized;
        }
      }
      throw error;
    }
  }

  #filePath(): string {
    return join(this.#directory, STORE_FILENAME);
  }

  #requireEncryption(): void {
    if (!this.#encryption.available()) {
      throw new PersonalCalendarStoreError(
        "Operating-system secure storage is unavailable.",
        "secure_storage_unavailable",
      );
    }
  }

  #loadRecords(): readonly StoredCalendarRecordV1[] {
    this.#requireEncryption();
    const path = this.#filePath();
    if (!existsSync(path)) return [];
    let envelope: unknown;
    try {
      envelope = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new PersonalCalendarStoreError(
        "Personal calendar store could not be read.",
        "storage_corrupted",
      );
    }
    if (
      !isRecord(envelope) ||
      envelope.version !== 1 ||
      envelope.algorithm !== "os-secure-storage" ||
      typeof envelope.ciphertext !== "string"
    ) {
      throw new PersonalCalendarStoreError(
        "Personal calendar store envelope is invalid.",
        "storage_corrupted",
      );
    }
    let payload: unknown;
    try {
      const plaintext = this.#encryption.decrypt(
        Buffer.from(envelope.ciphertext, "base64"),
      );
      payload = JSON.parse(plaintext);
    } catch {
      throw new PersonalCalendarStoreError(
        "Personal calendar store could not be decrypted.",
        "storage_corrupted",
      );
    }
    if (
      !isRecord(payload) ||
      payload.version !== 1 ||
      !Array.isArray(payload.calendars)
    ) {
      throw new PersonalCalendarStoreError(
        "Personal calendar store payload is invalid.",
        "storage_corrupted",
      );
    }
    return payload.calendars.map((item) => parseStoredCalendar(item));
  }

  #saveRecords(calendars: readonly StoredCalendarRecordV1[]): void {
    this.#requireEncryption();
    mkdirSync(this.#directory, { recursive: true });
    const payload: StoredPayloadV1 = {
      calendars,
      version: 1,
    };
    const envelope: EncryptedEnvelopeV1 = {
      algorithm: "os-secure-storage",
      ciphertext: this.#encryption
        .encrypt(JSON.stringify(payload))
        .toString("base64"),
      version: 1,
    };
    const targetPath = this.#filePath();
    const tempPath = join(
      this.#directory,
      `${STORE_FILENAME}.${randomUUID().slice(0, 12)}.tmp`,
    );
    writeFileSync(tempPath, JSON.stringify(envelope), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      renameSync(tempPath, targetPath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }
}

function parseStoredCalendar(value: unknown): StoredCalendarRecordV1 {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.provider !== "string" ||
    !PROVIDERS.has(value.provider as PersonalCalendarProviderV1) ||
    typeof value.label !== "string" ||
    typeof value.url !== "string" ||
    typeof value.createdAt !== "string" ||
    (value.status !== "connected" && value.status !== "error")
  ) {
    throw new PersonalCalendarStoreError(
      "Personal calendar record is malformed.",
      "storage_corrupted",
    );
  }
  return {
    ...(typeof value.color === "string" ? { color: value.color } : {}),
    createdAt: value.createdAt,
    ...(typeof value.email === "string" ? { email: value.email } : {}),
    id: value.id,
    label: value.label,
    ...(typeof value.lastError === "string"
      ? { lastError: value.lastError }
      : {}),
    ...(typeof value.lastSyncedAt === "string"
      ? { lastSyncedAt: value.lastSyncedAt }
      : {}),
    ...(typeof value.password === "string" ? { password: value.password } : {}),
    provider: value.provider as PersonalCalendarProviderV1,
    status: value.status,
    url: value.url,
    ...(typeof value.username === "string" ? { username: value.username } : {}),
  };
}
