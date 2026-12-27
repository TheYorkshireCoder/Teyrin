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
    "repo_binding",
    "skill",
    "vault_manifest",
  ],
);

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
  readonly namespaceId: string;
}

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
  const encryptionKey = Buffer.from(
    hkdfSync(
      "sha256",
      master,
      Buffer.from("teyrin-cloud-sync-v1-salt", "utf8"),
      Buffer.from("teyrin-cloud-sync-v1-aes256gcm", "utf8"),
      32,
    ),
  );
  const namespaceId = createHmac("sha256", master)
    .update("teyrin-cloud-sync-v1-namespace")
    .digest("hex")
    .slice(0, 40);
  return { encryptionKey, namespaceId };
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

export function assertSyncSafeRecord(record: SyncPlaintextRecordV1): void {
  if (!ALLOWED_SYNC_RECORD_KINDS.has(record.kind)) {
    throw new TypeError(`Unsupported sync record kind: ${String(record.kind)}`);
  }
  if (!record.id.trim() || record.id.length > 160) {
    throw new TypeError("Sync record id must be between 1 and 160 characters.");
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
  if (!Number.isInteger(record.revision) || record.revision < 1) {
    throw new TypeError("Sync record revision must be a positive integer.");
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
  const cipher = createCipheriv("aes-256-gcm", keys.encryptionKey, iv);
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
  const decipher = createDecipheriv("aes-256-gcm", keys.encryptionKey, iv);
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
  return JSON.parse(plaintext) as SyncPlaintextRecordV1;
}
