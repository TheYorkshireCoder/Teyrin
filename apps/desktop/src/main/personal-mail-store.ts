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

export type PersonalMailProviderV1 =
  "gmail" | "outlook_personal" | "icloud" | "fastmail" | "imap";

export type PersonalMailSmtpTlsModeV1 = "tls" | "starttls";

export interface PersonalMailPresetV1 {
  readonly helpNote: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: boolean;
  readonly label: string;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: PersonalMailSmtpTlsModeV1;
}

export const PERSONAL_MAIL_PRESETS_V1: Readonly<
  Record<PersonalMailProviderV1, PersonalMailPresetV1>
> = {
  fastmail: {
    helpNote: "Use a Fastmail App Password.",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    imapTls: true,
    label: "Fastmail",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpTls: "tls",
  },
  gmail: {
    helpNote:
      "Use a Google App Password (myaccount.google.com/apppasswords) — works with personal @gmail.com and Google Workspace.",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    label: "Gmail",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: "tls",
  },
  icloud: {
    helpNote: "Use an Apple App-Specific Password from appleid.apple.com.",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapTls: true,
    label: "iCloud Mail",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpTls: "starttls",
  },
  imap: {
    helpNote: "Enter your mail provider's IMAP and SMTP server details.",
    imapHost: "",
    imapPort: 993,
    imapTls: true,
    label: "Custom IMAP/SMTP",
    smtpHost: "",
    smtpPort: 587,
    smtpTls: "starttls",
  },
  outlook_personal: {
    helpNote:
      "Works with personal @outlook.com, @hotmail.com, and @live.com accounts without Microsoft 365.",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    label: "Outlook.com",
    smtpHost: "smtp-mail.outlook.com",
    smtpPort: 587,
    smtpTls: "starttls",
  },
};

export interface PersonalMailAccountViewV1 {
  readonly createdAt: string;
  readonly email: string;
  readonly id: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly label: string;
  readonly lastError?: string;
  readonly lastVerifiedAt?: string;
  readonly provider: PersonalMailProviderV1;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly status: "connected" | "error";
  readonly username: string;
}

export interface PersonalMailCredentialsV1 {
  readonly accountId: string;
  readonly email: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: boolean;
  readonly label: string;
  readonly password: string;
  readonly provider: PersonalMailProviderV1;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: PersonalMailSmtpTlsModeV1;
  readonly username: string;
}

export interface PersonalMailAccountInputV1 {
  readonly email: string;
  readonly id?: string;
  readonly imapHost?: string;
  readonly imapPort?: number;
  readonly imapTls?: boolean;
  readonly label?: string;
  readonly password?: string;
  readonly provider: PersonalMailProviderV1;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
  readonly smtpTls?: PersonalMailSmtpTlsModeV1;
  readonly username?: string;
}

export interface PersonalMailStoreOptionsV1 {
  readonly allowPrivateHosts?: boolean;
  readonly directory: string;
  readonly encryption: SecretEncryption;
  readonly now?: () => Date;
}

export class PersonalMailStoreError extends Error {
  constructor(
    message: string,
    readonly code:
      | "account_not_found"
      | "invalid_account"
      | "invalid_host"
      | "secure_storage_unavailable"
      | "storage_corrupted",
  ) {
    super(message);
    this.name = "PersonalMailStoreError";
  }
}

interface StoredAccountRecordV1 {
  readonly createdAt: string;
  readonly email: string;
  readonly id: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: boolean;
  readonly label: string;
  readonly lastError?: string;
  readonly lastVerifiedAt?: string;
  readonly password: string;
  readonly provider: PersonalMailProviderV1;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: PersonalMailSmtpTlsModeV1;
  readonly status: "connected" | "error";
  readonly username: string;
}

interface StoredPayloadV1 {
  readonly accounts: readonly StoredAccountRecordV1[];
  readonly version: 1;
}

interface EncryptedEnvelopeV1 {
  readonly algorithm: "os-secure-storage";
  readonly ciphertext: string;
  readonly version: 1;
}

const STORE_FILENAME = "personal-mail-accounts.v1.enc";
const PROVIDERS = new Set<PersonalMailProviderV1>([
  "gmail",
  "outlook_personal",
  "icloud",
  "fastmail",
  "imap",
]);

/** Redacts a secret (and its base64 encoding) from any error or log string. */
export function redactSecretValue(text: string, secret?: string): string {
  if (!secret) return text;
  let result = text.split(secret).join("[REDACTED]");
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  if (b64.length >= 4) {
    result = result.split(b64).join("[REDACTED]");
  }
  return result;
}

/**
 * Validates an IMAP/SMTP hostname and blocks private, loopback, link-local,
 * and internal SSRF targets unless `allowPrivateHosts` is explicitly enabled
 * (for local test servers).
 */
export function assertSafeMailHost(
  rawHost: string,
  options?: { readonly allowPrivateHosts?: boolean },
): string {
  if (typeof rawHost !== "string") {
    throw new PersonalMailStoreError(
      "Mail server host is required.",
      "invalid_host",
    );
  }
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) {
    throw new PersonalMailStoreError(
      "Mail server host must be between 1 and 253 characters.",
      "invalid_host",
    );
  }
  if (/[\s\r\n\0/\\@?#,;]/u.test(host)) {
    throw new PersonalMailStoreError(
      "Mail server host contains invalid characters.",
      "invalid_host",
    );
  }

  const unbracketed =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const isIpv6 = unbracketed.includes(":");
  if (isIpv6) {
    if (!/^[0-9a-f:.]+$/u.test(unbracketed)) {
      throw new PersonalMailStoreError(
        "Mail server IPv6 host is invalid.",
        "invalid_host",
      );
    }
    if (!options?.allowPrivateHosts && isPrivateIpv6(unbracketed)) {
      throw new PersonalMailStoreError(
        `Refusing private or loopback mail host: ${host}`,
        "invalid_host",
      );
    }
    return unbracketed;
  }

  if (
    !/^[a-z0-9.-]+$/u.test(unbracketed) ||
    unbracketed.startsWith(".") ||
    unbracketed.endsWith(".") ||
    unbracketed.includes("..")
  ) {
    throw new PersonalMailStoreError(
      "Mail server hostname is invalid.",
      "invalid_host",
    );
  }

  if (options?.allowPrivateHosts) {
    return unbracketed;
  }

  // Block localhost and internal suffixes.
  if (
    unbracketed === "localhost" ||
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal") ||
    unbracketed.endsWith(".localdomain")
  ) {
    throw new PersonalMailStoreError(
      `Refusing private or loopback mail host: ${host}`,
      "invalid_host",
    );
  }

  // Block integer/hex/octal single-label numeric hosts (e.g. 2130706433, 0x7f000001).
  if (/^(?:\d+|0x[0-9a-f]+)$/u.test(unbracketed)) {
    throw new PersonalMailStoreError(
      `Refusing numeric IP mail host: ${host}`,
      "invalid_host",
    );
  }

  // Check dotted IPv4 literals (including octal/hex octet attempts).
  const labels = unbracketed.split(".");
  if (
    labels.length === 4 &&
    labels.every((part) => /^(?:\d+|0x[0-9a-f]+)$/u.test(part))
  ) {
    const octets = labels.map((part) => parseIpv4Octet(part));
    if (octets.some((o) => o === undefined)) {
      throw new PersonalMailStoreError(
        `Refusing malformed IPv4 mail host: ${host}`,
        "invalid_host",
      );
    }
    const [a, b] = octets as [number, number, number, number];
    if (isPrivateIpv4(a, b)) {
      throw new PersonalMailStoreError(
        `Refusing private or loopback mail host: ${host}`,
        "invalid_host",
      );
    }
    return unbracketed;
  }

  // Require at least one dot for public DNS hostnames.
  if (labels.length < 2) {
    throw new PersonalMailStoreError(
      `Mail server host must be a fully qualified domain name: ${host}`,
      "invalid_host",
    );
  }

  return unbracketed;
}

function parseIpv4Octet(part: string): number | undefined {
  // Reject octal/hex tricks like 0177 or 0x7f as ambiguous SSRF vectors.
  if (part.startsWith("0x") || (part.length > 1 && part.startsWith("0"))) {
    return undefined;
  }
  const value = Number(part);
  if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
  return value;
}

function isPrivateIpv4(a: number, b: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast & reserved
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

function assertPort(port: number, label: string): number {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new PersonalMailStoreError(
      `${label} port must be between 1 and 65535.`,
      "invalid_account",
    );
  }
  return port;
}

function assertEmail(rawEmail: string): string {
  const email = rawEmail.trim();
  if (
    !email ||
    email.length > 320 ||
    /[\r\n\0]/u.test(email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
  ) {
    throw new PersonalMailStoreError(
      "A valid email address is required.",
      "invalid_account",
    );
  }
  return email;
}

function toPublicView(
  record: StoredAccountRecordV1,
): PersonalMailAccountViewV1 {
  return {
    createdAt: record.createdAt,
    email: record.email,
    id: record.id,
    imapHost: record.imapHost,
    imapPort: record.imapPort,
    label: record.label,
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    ...(record.lastVerifiedAt !== undefined
      ? { lastVerifiedAt: record.lastVerifiedAt }
      : {}),
    provider: record.provider,
    smtpHost: record.smtpHost,
    smtpPort: record.smtpPort,
    status: record.status,
    username: record.username,
  };
}

function toCredentials(
  record: StoredAccountRecordV1,
): PersonalMailCredentialsV1 {
  return {
    accountId: record.id,
    email: record.email,
    imapHost: record.imapHost,
    imapPort: record.imapPort,
    imapTls: record.imapTls,
    label: record.label,
    password: record.password,
    provider: record.provider,
    smtpHost: record.smtpHost,
    smtpPort: record.smtpPort,
    smtpTls: record.smtpTls,
    username: record.username,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Encrypted multi-account store for personal email credentials.
 * Persists all accounts in an OS-encrypted file and never exposes passwords
 * in public account views (Security Rule 1).
 */
export class PersonalMailStore {
  readonly #allowPrivateHosts: boolean;
  readonly #directory: string;
  readonly #encryption: SecretEncryption;
  readonly #now: () => Date;

  constructor(options: PersonalMailStoreOptionsV1) {
    if (!options.directory || !options.directory.trim()) {
      throw new PersonalMailStoreError(
        "Personal mail store directory is required.",
        "secure_storage_unavailable",
      );
    }
    this.#allowPrivateHosts = options.allowPrivateHosts ?? false;
    this.#directory = options.directory;
    this.#encryption = options.encryption;
    this.#now = options.now ?? (() => new Date());
    this.#requireEncryption();
  }

  list(): readonly PersonalMailAccountViewV1[] {
    return this.#loadRecords().map(toPublicView);
  }

  findAccount(query: string): PersonalMailAccountViewV1 | undefined {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const records = this.#loadRecords();
    const byId = records.find((record) => record.id === trimmed);
    if (byId) return toPublicView(byId);
    const lower = trimmed.toLowerCase();
    const byEmail = records.find(
      (record) => record.email.toLowerCase() === lower,
    );
    if (byEmail) return toPublicView(byEmail);
    const byLabel = records.find(
      (record) => record.label.toLowerCase() === lower,
    );
    return byLabel ? toPublicView(byLabel) : undefined;
  }

  addOrUpdate(input: PersonalMailAccountInputV1): PersonalMailAccountViewV1 {
    if (!PROVIDERS.has(input.provider)) {
      throw new PersonalMailStoreError(
        `Unsupported mail provider: ${String(input.provider)}`,
        "invalid_account",
      );
    }
    const email = assertEmail(input.email);
    const username = input.username?.trim() || email;
    if (/[\r\n\0]/u.test(username) || username.length > 320) {
      throw new PersonalMailStoreError(
        "Username contains invalid characters.",
        "invalid_account",
      );
    }

    const preset = PERSONAL_MAIL_PRESETS_V1[input.provider];
    const imapHost = assertSafeMailHost(
      input.imapHost?.trim() || preset.imapHost,
      { allowPrivateHosts: this.#allowPrivateHosts },
    );
    const smtpHost = assertSafeMailHost(
      input.smtpHost?.trim() || preset.smtpHost,
      { allowPrivateHosts: this.#allowPrivateHosts },
    );
    const imapPort = assertPort(input.imapPort ?? preset.imapPort, "IMAP");
    const smtpPort = assertPort(input.smtpPort ?? preset.smtpPort, "SMTP");
    const imapTls = input.imapTls ?? preset.imapTls;
    const smtpTls = input.smtpTls ?? preset.smtpTls;
    if (smtpTls !== "tls" && smtpTls !== "starttls") {
      throw new PersonalMailStoreError(
        "SMTP TLS mode must be 'tls' or 'starttls'.",
        "invalid_account",
      );
    }

    const records = [...this.#loadRecords()];
    const existingIndex = input.id
      ? records.findIndex((record) => record.id === input.id)
      : -1;
    const existing = existingIndex >= 0 ? records[existingIndex] : undefined;

    const password =
      input.password !== undefined && input.password.length > 0
        ? input.password
        : existing?.password;
    if (!password) {
      throw new PersonalMailStoreError(
        "An app password or account password is required.",
        "invalid_account",
      );
    }
    if (/[\r\n\0]/u.test(password)) {
      throw new PersonalMailStoreError(
        "Password cannot contain newline or null characters.",
        "invalid_account",
      );
    }

    const label = (
      input.label?.trim() ||
      existing?.label ||
      `${preset.label} (${email})`
    ).slice(0, 120);

    const nextRecord: StoredAccountRecordV1 = {
      createdAt: existing?.createdAt ?? this.#now().toISOString(),
      email,
      id:
        existing?.id ??
        input.id?.trim() ??
        `pmail_${randomUUID().slice(0, 12)}`,
      imapHost,
      imapPort,
      imapTls,
      label,
      ...(existing?.lastVerifiedAt !== undefined
        ? { lastVerifiedAt: existing.lastVerifiedAt }
        : {}),
      password,
      provider: input.provider,
      smtpHost,
      smtpPort,
      smtpTls,
      status: existing?.status ?? "connected",
      username,
    };

    if (existingIndex >= 0) {
      records[existingIndex] = nextRecord;
    } else {
      records.push(nextRecord);
    }
    this.#saveRecords(records);
    return toPublicView(nextRecord);
  }

  remove(accountId: string): readonly PersonalMailAccountViewV1[] {
    const records = this.#loadRecords();
    const filtered = records.filter((record) => record.id !== accountId);
    if (filtered.length !== records.length) {
      this.#saveRecords(filtered);
    }
    return filtered.map(toPublicView);
  }

  markVerified(
    accountId: string,
    ok: boolean,
    error?: string,
  ): PersonalMailAccountViewV1 | undefined {
    const records = [...this.#loadRecords()];
    const index = records.findIndex((record) => record.id === accountId);
    if (index < 0) return undefined;
    const current = records[index]!;
    const updated: StoredAccountRecordV1 = ok
      ? {
          createdAt: current.createdAt,
          email: current.email,
          id: current.id,
          imapHost: current.imapHost,
          imapPort: current.imapPort,
          imapTls: current.imapTls,
          label: current.label,
          lastVerifiedAt: this.#now().toISOString(),
          password: current.password,
          provider: current.provider,
          smtpHost: current.smtpHost,
          smtpPort: current.smtpPort,
          smtpTls: current.smtpTls,
          status: "connected",
          username: current.username,
        }
      : {
          createdAt: current.createdAt,
          email: current.email,
          id: current.id,
          imapHost: current.imapHost,
          imapPort: current.imapPort,
          imapTls: current.imapTls,
          label: current.label,
          lastError: redactSecretValue(
            (error?.trim() || "Connection verification failed.").slice(0, 300),
            current.password,
          ),
          ...(current.lastVerifiedAt !== undefined
            ? { lastVerifiedAt: current.lastVerifiedAt }
            : {}),
          password: current.password,
          provider: current.provider,
          smtpHost: current.smtpHost,
          smtpPort: current.smtpPort,
          smtpTls: current.smtpTls,
          status: "error",
          username: current.username,
        };
    records[index] = updated;
    this.#saveRecords(records);
    return toPublicView(updated);
  }

  async withCredentials<T>(
    accountId: string,
    op: (creds: PersonalMailCredentialsV1) => Promise<T>,
  ): Promise<T> {
    const records = this.#loadRecords();
    const record = records.find((item) => item.id === accountId);
    if (!record) {
      throw new PersonalMailStoreError(
        `Personal mail account not found: ${accountId}`,
        "account_not_found",
      );
    }
    const creds = toCredentials(record);
    try {
      return await op(creds);
    } catch (error) {
      if (error instanceof Error) {
        const redacted = redactSecretValue(error.message, creds.password);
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
      throw new PersonalMailStoreError(
        "Operating-system secure storage is unavailable.",
        "secure_storage_unavailable",
      );
    }
  }

  #loadRecords(): readonly StoredAccountRecordV1[] {
    this.#requireEncryption();
    const path = this.#filePath();
    if (!existsSync(path)) return [];
    let envelope: unknown;
    try {
      envelope = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new PersonalMailStoreError(
        "Personal mail credential store could not be read.",
        "storage_corrupted",
      );
    }
    if (
      !isRecord(envelope) ||
      envelope.version !== 1 ||
      envelope.algorithm !== "os-secure-storage" ||
      typeof envelope.ciphertext !== "string"
    ) {
      throw new PersonalMailStoreError(
        "Personal mail credential store envelope is invalid.",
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
      throw new PersonalMailStoreError(
        "Personal mail credential store could not be decrypted.",
        "storage_corrupted",
      );
    }
    if (
      !isRecord(payload) ||
      payload.version !== 1 ||
      !Array.isArray(payload.accounts)
    ) {
      throw new PersonalMailStoreError(
        "Personal mail credential store payload is invalid.",
        "storage_corrupted",
      );
    }
    return payload.accounts.map((item) => parseStoredAccount(item));
  }

  #saveRecords(records: readonly StoredAccountRecordV1[]): void {
    this.#requireEncryption();
    mkdirSync(this.#directory, { recursive: true });
    const payload: StoredPayloadV1 = {
      accounts: records,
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
      `${STORE_FILENAME}.${randomUUID()}.tmp`,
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

function parseStoredAccount(value: unknown): StoredAccountRecordV1 {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.provider !== "string" ||
    !PROVIDERS.has(value.provider as PersonalMailProviderV1) ||
    typeof value.label !== "string" ||
    typeof value.email !== "string" ||
    typeof value.username !== "string" ||
    typeof value.password !== "string" ||
    typeof value.imapHost !== "string" ||
    typeof value.imapPort !== "number" ||
    typeof value.imapTls !== "boolean" ||
    typeof value.smtpHost !== "string" ||
    typeof value.smtpPort !== "number" ||
    (value.smtpTls !== "tls" && value.smtpTls !== "starttls") ||
    typeof value.createdAt !== "string" ||
    (value.status !== "connected" && value.status !== "error")
  ) {
    throw new PersonalMailStoreError(
      "Personal mail account record is corrupted.",
      "storage_corrupted",
    );
  }
  return {
    createdAt: value.createdAt,
    email: value.email,
    id: value.id,
    imapHost: value.imapHost,
    imapPort: value.imapPort,
    imapTls: value.imapTls,
    label: value.label,
    ...(typeof value.lastError === "string"
      ? { lastError: value.lastError }
      : {}),
    ...(typeof value.lastVerifiedAt === "string"
      ? { lastVerifiedAt: value.lastVerifiedAt }
      : {}),
    password: value.password,
    provider: value.provider as PersonalMailProviderV1,
    smtpHost: value.smtpHost,
    smtpPort: value.smtpPort,
    smtpTls: value.smtpTls,
    status: value.status,
    username: value.username,
  };
}
