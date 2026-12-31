import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

/**
 * End-to-end encryption for Teyrin Cloud Sync (Phase S2).
 *
 * Every synced record payload is encrypted client-side with AES-256-GCM using a
 * key derived from the subscriber's Sync Recovery Key. Teyrin's sync servers
 * store routing metadata (device name, platform, record kind, timestamps) and
 * authenticated ciphertext, and cannot read record contents.
 */

export type SyncRecordKindV1 =
  | "automation_definition"
  | "conversation_delta"
  | "decision"
  | "document_meta"
  | "favourite_models"
  | "memory"
  | "project"
  | "provider_key_vault"
  | "repo_binding"
  | "skill"
  | "vault_manifest";

export const ALLOWED_SYNC_RECORD_KINDS: ReadonlySet<SyncRecordKindV1> = new Set(
  [
    "automation_definition",
    "conversation_delta",
    "decision",
    "document_meta",
    "favourite_models",
    "memory",
    "project",
    "provider_key_vault",
    "repo_binding",
    "skill",
    "vault_manifest",
  ],
);

/**
 * Closed allowlist of AI model provider IDs permitted inside opt-in
 * `provider_key_vault` envelopes. Local CLI sessions, refresh tokens, programs
 * run on one computer, and host permissions are NEVER allowed here. The same
 * envelopes carry connected apps between computers (`connection_<id>` records,
 * see `assertValidConnectionRecord`), which older apps skip.
 */
export type VaultProviderIdV1 =
  | "alibaba"
  | "allmodels"
  | "anthropic"
  | "deepseek"
  | "google"
  | "minimax"
  | "mistral"
  | "nvidia"
  | "openai"
  | "openrouter";

export const ALLOWED_VAULT_PROVIDER_IDS: ReadonlySet<VaultProviderIdV1> =
  new Set([
    "alibaba",
    "allmodels",
    "anthropic",
    "deepseek",
    "google",
    "minimax",
    "mistral",
    "nvidia",
    "openai",
    "openrouter",
  ]);

const ALLOWED_VAULT_PAYLOAD_KEYS = new Set([
  "apiKey",
  "deleted",
  "deletedAt",
  "providerId",
  "schemaVersion",
  "updatedAt",
]);

export interface SyncPlaintextRecordV1 {
  readonly deleted?: boolean;
  readonly id: string;
  readonly kind: SyncRecordKindV1;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface EncryptedSyncEnvelopeV1 {
  readonly ciphertextBase64: string;
  readonly id: string;
  readonly ivBase64: string;
  readonly kind: SyncRecordKindV1;
  readonly namespaceId: string;
  readonly revision: number;
  readonly schemaVersion: 1;
  readonly tagBase64: string;
  readonly updatedAt: string;
}

export interface DerivedSyncKeysV1 {
  readonly encryptionKey: Buffer;
  /**
   * Separate domain-separated AES-256-GCM key used strictly for opt-in
   * `provider_key_vault` envelopes so provider API keys are cryptographically
   * isolated from ordinary chat/project sync payloads.
   */
  readonly keyVaultEncryptionKey: Buffer;
  readonly namespaceId: string;
}

export const CONNECTION_RECORD_PREFIX = "connection_";

export type SyncedConnectionAppV1 =
  | "cloudflare"
  | "github"
  | "mcp"
  | "microsoft_365"
  | "notion"
  | "sentry"
  | "supabase";

/**
 * A connected app, for the owner's other computers.
 *
 * `signIn` says how the other computer gets in. `cloud`: it asks Teyrin Cloud
 * for short-lived access, so nothing reusable is in the record. `key`: a fixed
 * key, which only the owner's devices can open. `none`: the app needs neither.
 */
export interface SyncedConnectionV1 {
  readonly app: SyncedConnectionAppV1;
  readonly connectorId: string;
  /** The computer it is connected on, so that one knows its own records. */
  readonly from?: string;
  /** What the app needs besides a sign-in, such as an account id. */
  readonly details?: Readonly<Record<string, string | readonly string[]>>;
  /** For `mcp` with a fixed key: the exact headers. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly key?: string;
  readonly name: string;
  readonly signIn: "cloud" | "key" | "none";
  /** For `mcp`: a public https address. Never a program to run. */
  readonly url?: string;
}

const CONNECTION_APPS: ReadonlySet<unknown> = new Set<SyncedConnectionAppV1>([
  "cloudflare",
  "github",
  "mcp",
  "microsoft_365",
  "notion",
  "sentry",
  "supabase",
]);
const CONNECTION_PAYLOAD_KEYS = new Set([
  "app",
  "connectorId",
  "deleted",
  "details",
  "from",
  "headers",
  "key",
  "name",
  "schemaVersion",
  "signIn",
  "url",
]);
const MAX_CONNECTION_BYTES = 32_768;

const RECOVERY_KEY_PREFIX = "TEYRIN-SYNC-";
const RECOVERY_KEY_BYTES = 32;
const IV_BYTES = 12;

/**
 * Secrets, private chats, and host-only permissions that must NEVER leave the
 * device even in encrypted form.
 */
const FORBIDDEN_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b/u,
  /\brk_(?:live|test)_[A-Za-z0-9]{12,}\b/u,
  /\bwhsec_[A-Za-z0-9]{12,}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/u,
  /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b/u,
  /\bsk-[A-Za-z0-9]{20,}\b/u,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\bGOCSPX-[A-Za-z0-9_-]{12,}\b/u,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/u,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/u,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s@:]+:[^/\s@]+@/iu,
];

const FORBIDDEN_PAYLOAD_KEYS = new Set([
  "accessToken",
  "alwaysAllow",
  "always_allow",
  "apiKey",
  "clientSecret",
  "oauthToken",
  "privateKey",
  "refreshToken",
  "secret",
]);

function computeRecoveryKeyChecksum(hex64: string): string {
  return createHash("sha256")
    .update(`teyrin-sync-key-checksum-v2:${hex64}`, "utf8")
    .digest("hex")
    .slice(0, 4)
    .toUpperCase();
}

export function generateSyncRecoveryKey(): string {
  const hex = randomBytes(RECOVERY_KEY_BYTES).toString("hex").toUpperCase();
  const checksum = computeRecoveryKeyChecksum(hex);
  const groups = hex.match(/.{1,8}/gu) ?? [hex];
  return `${RECOVERY_KEY_PREFIX}${groups.join("-")}-${checksum}`;
}

export function normalizeRecoveryKey(raw: string): Buffer {
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new TypeError("Sync Recovery Key must start with TEYRIN-SYNC-.");
  }
  const hex = cleaned.slice(RECOVERY_KEY_PREFIX.length).replace(/-/gu, "");
  if (!/^[0-9A-F]{68}$/u.test(hex)) {
    throw new TypeError(
      "That recovery key is incomplete or has a typing mistake. Check every character and try again.",
    );
  }
  const keyHex = hex.slice(0, 64);
  const providedChecksum = hex.slice(64, 68);
  const expectedChecksum = computeRecoveryKeyChecksum(keyHex);
  if (providedChecksum !== expectedChecksum) {
    throw new TypeError(
      "That recovery key has a typing mistake. Double-check every character and try again.",
    );
  }
  return Buffer.from(keyHex, "hex");
}

export function deriveSyncKeys(recoveryKey: string): DerivedSyncKeysV1 {
  const master = normalizeRecoveryKey(recoveryKey);
  const salt = Buffer.from("teyrin-cloud-sync-v1-salt", "utf8");
  const encryptionKey = Buffer.from(
    hkdfSync(
      "sha256",
      master,
      salt,
      Buffer.from("teyrin-cloud-sync-v1-aes256gcm", "utf8"),
      32,
    ),
  );
  const keyVaultEncryptionKey = Buffer.from(
    hkdfSync(
      "sha256",
      master,
      salt,
      Buffer.from("teyrin-key-vault-v1-aes256gcm", "utf8"),
      32,
    ),
  );
  const namespaceId = createHmac("sha256", master)
    .update("teyrin-cloud-sync-v1-namespace")
    .digest("hex")
    .slice(0, 40);
  return { encryptionKey, keyVaultEncryptionKey, namespaceId };
}

function scanPayloadForForbiddenContent(value: unknown, depth = 0): void {
  if (depth > 16) {
    throw new TypeError("Sync payload exceeds maximum nesting depth.");
  }
  if (typeof value === "string") {
    for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
      if (pattern.test(value)) {
        throw new TypeError(
          "Sync refused: payload appears to contain an API key, token, or private key.",
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) scanPayloadForForbiddenContent(entry, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (FORBIDDEN_PAYLOAD_KEYS.has(key)) {
        throw new TypeError(
          `Sync refused: field "${key}" must remain strictly local on each computer.`,
        );
      }
      scanPayloadForForbiddenContent(entry, depth + 1);
    }
  }
}

function assertValidProviderKeyVaultRecord(
  record: SyncPlaintextRecordV1,
): void {
  const match = /^provider_key_([a-z0-9_-]{2,32})$/u.exec(record.id);
  const providerId = match?.[1] as VaultProviderIdV1 | undefined;
  if (!providerId || !ALLOWED_VAULT_PROVIDER_IDS.has(providerId)) {
    throw new TypeError(
      `Provider key vault refused: unsupported provider record id "${record.id}".`,
    );
  }
  const payload = record.payload;
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_VAULT_PAYLOAD_KEYS.has(key)) {
      throw new TypeError(
        `Provider key vault refused: unexpected field "${key}".`,
      );
    }
  }
  if (payload["schemaVersion"] !== 1) {
    throw new TypeError("Provider key vault requires schemaVersion 1.");
  }
  if (payload["providerId"] !== providerId) {
    throw new TypeError(
      "Provider key vault providerId must match the record id.",
    );
  }
  if (
    typeof payload["updatedAt"] !== "string" ||
    !Number.isFinite(Date.parse(payload["updatedAt"]))
  ) {
    throw new TypeError(
      "Provider key vault requires a valid updatedAt timestamp.",
    );
  }
  const isDeleted = record.deleted === true || payload["deleted"] === true;
  if (isDeleted) {
    if (payload["apiKey"] !== undefined && payload["apiKey"] !== "") {
      throw new TypeError(
        "Deleted provider key vault records must not include an apiKey.",
      );
    }
    return;
  }
  const apiKey = payload["apiKey"];
  if (typeof apiKey !== "string") {
    throw new TypeError("Provider key vault record requires an apiKey string.");
  }
  const trimmed = apiKey.trim();
  if (trimmed.length < 16 || trimmed.length > 2_048) {
    throw new TypeError(
      "Provider key vault apiKey must be between 16 and 2048 characters.",
    );
  }
  // eslint-disable-next-line no-control-regex -- rejects NUL and ASCII control chars
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new TypeError(
      "Provider key vault apiKey must not contain control characters.",
    );
  }
  if (
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/u.test(
      trimmed,
    ) ||
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s@:]+:[^/\s@]+@/iu.test(
      trimmed,
    )
  ) {
    throw new TypeError(
      "Provider key vault only stores model provider API keys, never private keys or database URIs.",
    );
  }
}

// eslint-disable-next-line no-control-regex -- rejects NUL and ASCII control chars
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

function isPlainText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function isPublicHttpsAddress(value: unknown): boolean {
  if (!isPlainText(value, 2_048)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Reads a connected app from a decrypted payload, or refuses it. */
export function readSyncedConnection(
  id: string,
  payload: Readonly<Record<string, unknown>>,
): SyncedConnectionV1 {
  const refuse = (why: string): never => {
    throw new TypeError(`Connection sync refused: ${why}.`);
  };
  for (const key of Object.keys(payload)) {
    if (!CONNECTION_PAYLOAD_KEYS.has(key)) refuse("unexpected field");
  }
  const connectorId = id.slice(CONNECTION_RECORD_PREFIX.length);
  if (
    !id.startsWith(CONNECTION_RECORD_PREFIX) ||
    !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(connectorId) ||
    payload["connectorId"] !== connectorId
  ) {
    refuse("invalid id");
  }
  if (payload["schemaVersion"] !== 1) refuse("unknown version");
  const { app, details, from, headers, key, name, signIn, url } = payload;
  if (!CONNECTION_APPS.has(app)) refuse("unknown app");
  if (!isPlainText(name, 120)) refuse("invalid name");
  if (from !== undefined && !isPlainText(from, 200)) refuse("invalid source");
  if (signIn !== "cloud" && signIn !== "key" && signIn !== "none") {
    refuse("unknown sign-in");
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_CONNECTION_BYTES) {
    refuse("too large");
  }
  if (app === "mcp") {
    if (!isPublicHttpsAddress(url)) refuse("invalid address");
    if (key !== undefined) refuse("unexpected key");
  } else if (url !== undefined || headers !== undefined) {
    refuse("unexpected address");
  }
  const hasSecret = app === "mcp" ? headers !== undefined : key !== undefined;
  if (hasSecret !== (signIn === "key")) refuse("key does not match sign-in");
  if (key !== undefined && !isPlainText(key, 4_096)) refuse("invalid key");
  if (headers !== undefined) {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
      refuse("invalid headers");
    }
    const entries = Object.entries(headers as Record<string, unknown>);
    if (
      entries.length === 0 ||
      entries.length > 20 ||
      entries.some(
        ([header, value]) =>
          !/^[A-Za-z0-9-]{1,64}$/u.test(header) || !isPlainText(value, 8_192),
      )
    ) {
      refuse("invalid headers");
    }
  }
  if (details !== undefined) {
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      refuse("invalid details");
    }
    for (const [field, value] of Object.entries(
      details as Record<string, unknown>,
    )) {
      const values = Array.isArray(value) ? (value as unknown[]) : [value];
      if (
        FORBIDDEN_PAYLOAD_KEYS.has(field) ||
        values.length > 100 ||
        values.some((entry) => !isPlainText(entry, 512))
      ) {
        refuse("invalid details");
      }
    }
  }
  return {
    app,
    connectorId,
    ...(details ? { details } : {}),
    ...(from ? { from } : {}),
    ...(headers ? { headers } : {}),
    ...(key ? { key } : {}),
    name,
    signIn,
    ...(url ? { url } : {}),
  } as SyncedConnectionV1;
}

function assertValidConnectionRecord(record: SyncPlaintextRecordV1): void {
  if (record.deleted !== true) {
    readSyncedConnection(record.id, record.payload);
    return;
  }
  // A removal carries nothing but the fact of it.
  const allowed = new Set(["connectorId", "deleted", "schemaVersion"]);
  if (Object.keys(record.payload).some((key) => !allowed.has(key))) {
    throw new TypeError("Connection sync refused: unexpected field.");
  }
}

export function assertSyncSafeRecord(record: SyncPlaintextRecordV1): void {
  if (!ALLOWED_SYNC_RECORD_KINDS.has(record.kind)) {
    throw new TypeError(`Unsupported sync record kind: ${String(record.kind)}`);
  }
  if (!record.id.trim() || record.id.length > 160) {
    throw new TypeError("Sync record id must be between 1 and 160 characters.");
  }
  if (!Number.isInteger(record.revision) || record.revision < 1) {
    throw new TypeError("Sync record revision must be a positive integer.");
  }
  if (record.kind === "provider_key_vault") {
    if (record.id.startsWith(CONNECTION_RECORD_PREFIX)) {
      assertValidConnectionRecord(record);
    } else {
      assertValidProviderKeyVaultRecord(record);
    }
    return;
  }
  if (
    record.id.startsWith("incog_") ||
    record.id.startsWith("private_") ||
    record.id.startsWith("vault_") ||
    record.payload["privacyMode"] === "incognito" ||
    record.payload["privacyMode"] === "vault" ||
    record.payload["localOnly"] === true ||
    (Array.isArray(record.payload["messages"]) &&
      record.payload["messages"].some(
        (m) =>
          m &&
          typeof m === "object" &&
          (m as Record<string, unknown>)["sensitivity"] === "restricted",
      ))
  ) {
    throw new TypeError(
      "Sync refused: incognito, vault, and Local-only conversations never leave the device.",
    );
  }
  scanPayloadForForbiddenContent(record.payload);
}

function buildAad(meta: {
  readonly id: string;
  readonly kind: SyncRecordKindV1;
  readonly namespaceId: string;
  readonly revision: number;
}): Buffer {
  return Buffer.from(
    `v1|${meta.namespaceId}|${meta.kind}|${meta.id}|${meta.revision}`,
    "utf8",
  );
}

export function encryptSyncRecord(
  keys: DerivedSyncKeysV1,
  record: SyncPlaintextRecordV1,
): EncryptedSyncEnvelopeV1 {
  assertSyncSafeRecord(record);
  const iv = randomBytes(IV_BYTES);
  const cipherKey =
    record.kind === "provider_key_vault"
      ? keys.keyVaultEncryptionKey
      : keys.encryptionKey;
  const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
  cipher.setAAD(
    buildAad({
      id: record.id,
      kind: record.kind,
      namespaceId: keys.namespaceId,
      revision: record.revision,
    }),
  );
  const plaintext = Buffer.from(JSON.stringify(record), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertextBase64: encrypted.toString("base64"),
    id: record.id,
    ivBase64: iv.toString("base64"),
    kind: record.kind,
    namespaceId: keys.namespaceId,
    revision: record.revision,
    schemaVersion: 1,
    tagBase64: tag.toString("base64"),
    updatedAt: record.updatedAt,
  };
}

export function decryptSyncRecord(
  keys: DerivedSyncKeysV1,
  envelope: EncryptedSyncEnvelopeV1,
): SyncPlaintextRecordV1 {
  if (envelope.schemaVersion !== 1) {
    throw new TypeError("Unsupported encrypted sync envelope version.");
  }
  if (envelope.namespaceId !== keys.namespaceId) {
    throw new TypeError("Encrypted sync record belongs to a different vault.");
  }
  const iv = Buffer.from(envelope.ivBase64, "base64");
  const tag = Buffer.from(envelope.tagBase64, "base64");
  const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");
  const decipherKey =
    envelope.kind === "provider_key_vault"
      ? keys.keyVaultEncryptionKey
      : keys.encryptionKey;
  const decipher = createDecipheriv("aes-256-gcm", decipherKey, iv);
  decipher.setAAD(
    buildAad({
      id: envelope.id,
      kind: envelope.kind,
      namespaceId: envelope.namespaceId,
      revision: envelope.revision,
    }),
  );
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
  const record = JSON.parse(plaintext) as SyncPlaintextRecordV1;
  if (
    record.kind !== envelope.kind ||
    record.id !== envelope.id ||
    record.revision !== envelope.revision
  ) {
    throw new TypeError(
      "Encrypted sync record metadata does not match envelope header.",
    );
  }
  return record;
}
