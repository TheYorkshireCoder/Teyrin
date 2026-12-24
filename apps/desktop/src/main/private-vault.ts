import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  CanonicalScopeV2,
  DataClassification,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  LocalStateProfileKeyProvider,
  LocalStateStore as LocalStateStoreType,
  LocalStateStoreOptions,
} from "@teyrin/local-state" with { "resolution-mode": "import" };
import { writePrivateFile } from "./private-files.js";

export const PRIVATE_VAULT_META_TABLE = "private_vault_meta_v1" as const;
export const PRIVATE_VAULT_CONVERSATION_TABLE =
  "private_vault_conv_v1" as const;
export const PRIVATE_VAULT_META_RESOURCE_ID = "vault_state" as const;
export const PRIVATE_VAULT_PROFILE_ID = "private-vault-v1" as const;
export const VAULT_RESET_CONFIRMATION_TEXT = "RESET VAULT" as const;

export const VAULT_AUTO_LOCK_OPTIONS = [5, 15, 30, 0] as const;
export type VaultAutoLockMinutes = (typeof VAULT_AUTO_LOCK_OPTIONS)[number];

export const DEFAULT_VAULT_AUTO_LOCK_MINUTES: VaultAutoLockMinutes = 15;

const PIN_MIN_LENGTH = 4;
const PIN_MAX_LENGTH = 12;
const PIN_SALT_BYTES = 16;
const PIN_DERIVED_KEY_BYTES = 64;

const LOCKOUT_THRESHOLD_ATTEMPTS = 5;
const LOCKOUT_SCHEDULE_MS = [30_000, 120_000, 300_000] as const;

const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_TITLE_LENGTH = 120;
const MAX_PREVIEW_LENGTH = 160;
const MAX_INCOGNITO_SESSIONS = 128;

export interface PrivateVaultEncryptionAdapterV1 {
  decryptString(buffer: Buffer): string;
  encryptString(plainText: string): Buffer;
  isEncryptionAvailable(): boolean;
}

export interface PrivateVaultStatusV1 {
  readonly autoLockMinutes: VaultAutoLockMinutes;
  readonly configured: boolean;
  readonly conversationCount: number;
  readonly failedAttempts: number;
  readonly lockedUntil: string | null;
  readonly remainingLockoutMs: number;
  readonly unlocked: boolean;
}

export interface PrivateVaultMessageV1 {
  readonly content: string;
  readonly createdAt: string;
  readonly id: string;
  readonly role: "assistant" | "user";
  readonly sensitivity?: DataClassification;
}

export interface PrivateVaultConversationRecordV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly messages: readonly PrivateVaultMessageV1[];
  readonly title: string;
  readonly updatedAt: string;
}

export interface PrivateVaultConversationInputV1 {
  readonly createdAt?: string;
  readonly id?: string;
  readonly messages: readonly {
    readonly content: string;
    readonly createdAt?: string;
    readonly id?: string;
    readonly role: "assistant" | "user";
    readonly sensitivity?: DataClassification;
  }[];
  readonly title?: string;
  readonly updatedAt?: string;
}

export interface PrivateVaultConversationSummaryV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly messageCount: number;
  readonly preview: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface PrivateVaultCreateOptionsV1 {
  readonly encryption?: PrivateVaultEncryptionAdapterV1;
  readonly keyProvider?: LocalStateProfileKeyProvider;
  readonly now?: () => number;
  readonly onLockStateChanged?: (status: PrivateVaultStatusV1) => void;
}

export interface IncognitoTurnV1 {
  readonly content: string;
  readonly createdAt: string;
  readonly id: string;
  readonly role: "assistant" | "user";
  readonly sensitivity?: DataClassification;
}

export interface IncognitoTurnInputV1 {
  readonly content: string;
  readonly createdAt?: string;
  readonly id?: string;
  readonly role: "assistant" | "user";
  readonly sensitivity?: DataClassification;
}

export interface IncognitoConversationRecordV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly turns: readonly IncognitoTurnV1[];
  readonly updatedAt: string;
}

interface PersistedVaultIndexEntryV1 {
  readonly createdAt: string;
  readonly id: string;
  readonly messageCount: number;
  readonly preview: string;
  readonly title: string;
  readonly updatedAt: string;
}

interface PersistedVaultMetaV1 {
  readonly autoLockMinutes: VaultAutoLockMinutes;
  readonly configured: boolean;
  readonly conversations: readonly PersistedVaultIndexEntryV1[];
  readonly failedAttempts: number;
  readonly lockoutUntilMs: number | null;
  readonly pinHashHex: string | null;
  readonly pinSaltHex: string | null;
  readonly schemaVersion: 1;
}

interface PersistedVaultConversationPayloadV1 {
  readonly createdAt?: string;
  readonly deleted?: boolean;
  readonly id: string;
  readonly messages?: readonly PrivateVaultMessageV1[];
  readonly schemaVersion: 1;
  readonly title?: string;
  readonly updatedAt?: string;
}

type LocalStateStoreCtor = new (
  options: LocalStateStoreOptions,
) => LocalStateStoreType;

/**
 * Thrown whenever any Private Vault read, write, or chat operation is attempted
 * while the vault is locked (or unconfigured). Fail-closed boundary.
 */
export class PrivateVaultLockedError extends Error {
  public constructor(
    message = "Private Vault is locked. Unlock with your PIN to access private chats.",
  ) {
    super(message);
    this.name = "PrivateVaultLockedError";
  }
}

/**
 * Thrown on invalid PIN format, incorrect PIN, active brute-force lockout, or
 * invalid reset confirmation.
 */
export class PrivateVaultAuthError extends Error {
  public readonly code:
    | "already_configured"
    | "invalid_confirmation"
    | "invalid_pin"
    | "invalid_pin_format"
    | "locked_out"
    | "not_configured";
  public readonly failedAttempts: number;
  public readonly remainingLockoutMs: number;

  public constructor(
    message: string,
    options?: {
      readonly code?: PrivateVaultAuthError["code"];
      readonly failedAttempts?: number;
      readonly remainingLockoutMs?: number;
    },
  ) {
    super(message);
    this.name = "PrivateVaultAuthError";
    this.code = options?.code ?? "invalid_pin";
    this.failedAttempts = options?.failedAttempts ?? 0;
    this.remainingLockoutMs = options?.remainingLockoutMs ?? 0;
  }
}

/**
 * Pure main-process RAM store for Incognito / Temporary chats.
 *
 * Never writes to SQLite, disk, ConversationMemoryService, or MemoryEngine.
 * Everything is discarded on `clear(id)`, `clearAll()`, or process exit.
 */
export class IncognitoSessionStore {
  readonly #sessions = new Map<
    string,
    {
      readonly createdAt: string;
      readonly id: string;
      turns: IncognitoTurnV1[];
      updatedAt: string;
    }
  >();
  readonly #now: () => number;

  public constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  public get(id: string): IncognitoConversationRecordV1 | undefined {
    if (typeof id !== "string" || !id.trim()) return undefined;
    const entry = this.#sessions.get(id);
    if (!entry) return undefined;
    return {
      createdAt: entry.createdAt,
      id: entry.id,
      turns: entry.turns.map((turn) => ({ ...turn })),
      updatedAt: entry.updatedAt,
    };
  }

  public has(id: string): boolean {
    return typeof id === "string" && this.#sessions.has(id);
  }

  public appendTurn(
    id: string,
    turn: IncognitoTurnInputV1,
  ): IncognitoConversationRecordV1 {
    assertConversationId(id);
    if (
      !turn ||
      typeof turn !== "object" ||
      (turn.role !== "user" && turn.role !== "assistant") ||
      typeof turn.content !== "string" ||
      !turn.content.trim()
    ) {
      throw new TypeError(
        "Incognito turn must include a valid role and content.",
      );
    }
    const nowIso = new Date(this.#now()).toISOString();
    let entry = this.#sessions.get(id);
    if (!entry) {
      if (this.#sessions.size >= MAX_INCOGNITO_SESSIONS) {
        const oldestId = this.#sessions.keys().next().value;
        if (oldestId) this.clear(oldestId);
      }
      entry = {
        createdAt: nowIso,
        id,
        turns: [],
        updatedAt: nowIso,
      };
      this.#sessions.set(id, entry);
    }
    const normalizedTurn: IncognitoTurnV1 = {
      content: turn.content,
      createdAt:
        typeof turn.createdAt === "string" && turn.createdAt.trim()
          ? turn.createdAt
          : nowIso,
      id:
        typeof turn.id === "string" && turn.id.trim()
          ? turn.id
          : `incog_msg_${randomUUID()}`,
      role: turn.role,
      ...(turn.sensitivity ? { sensitivity: turn.sensitivity } : {}),
    };
    entry.turns.push(normalizedTurn);
    entry.updatedAt = nowIso;
    return {
      createdAt: entry.createdAt,
      id: entry.id,
      turns: entry.turns.map((item) => ({ ...item })),
      updatedAt: entry.updatedAt,
    };
  }

  public clear(id: string): boolean {
    const existing = this.#sessions.get(id);
    if (!existing) return false;
    existing.turns.length = 0;
    this.#sessions.delete(id);
    return true;
  }

  public clearAll(): number {
    const count = this.#sessions.size;
    for (const entry of this.#sessions.values()) {
      entry.turns.length = 0;
    }
    this.#sessions.clear();
    return count;
  }

  public listIds(): readonly string[] {
    return [...this.#sessions.keys()];
  }
}

/**
 * PIN-Locked Encrypted Private Vault for sensitive personal chats.
 *
 * - Stores all vault metadata and chats strictly inside an isolated encrypted
 *   SQLite database (`secure/private-vault.sqlite`) keyed via Electron
 *   `safeStorage` (`secure/private-vault-key.enc`).
 * - Never stores plaintext PINs; hashes with `crypto.scryptSync(pin, salt, 64)`
 *   and a random 16-byte salt, verified with `crypto.timingSafeEqual`.
 * - Enforces progressive brute-force lockout after 5 wrong attempts (30s, 2m, 5m)
 *   and configurable idle auto-lock (5 / 15 / 30 / 0 minutes, default 15).
 * - Fails closed (`PrivateVaultLockedError`) on every read/write while locked.
 */
export class PrivateVaultService {
  readonly #databasePath: string;
  readonly #keyPath: string;
  readonly #encryption?: PrivateVaultEncryptionAdapterV1;
  readonly #customKeyProvider?: LocalStateProfileKeyProvider;
  readonly #LocalStateStore: LocalStateStoreCtor;
  readonly #now: () => number;
  readonly #onLockStateChanged?: (status: PrivateVaultStatusV1) => void;
  readonly #scope: CanonicalScopeV2;

  #store: LocalStateStoreType;
  #meta: PersistedVaultMetaV1;
  #unlocked = false;
  #lastActivityMs: number | null = null;
  #autoLockTimer?: NodeJS.Timeout;
  #closed = false;

  private constructor(params: {
    readonly databasePath: string;
    readonly keyPath: string;
    readonly encryption?: PrivateVaultEncryptionAdapterV1;
    readonly customKeyProvider?: LocalStateProfileKeyProvider;
    readonly LocalStateStore: LocalStateStoreCtor;
    readonly meta: PersistedVaultMetaV1;
    readonly now: () => number;
    readonly onLockStateChanged?: (status: PrivateVaultStatusV1) => void;
    readonly scope: CanonicalScopeV2;
    readonly store: LocalStateStoreType;
  }) {
    this.#databasePath = params.databasePath;
    this.#keyPath = params.keyPath;
    this.#encryption = params.encryption;
    this.#customKeyProvider = params.customKeyProvider;
    this.#LocalStateStore = params.LocalStateStore;
    this.#meta = params.meta;
    this.#now = params.now;
    this.#onLockStateChanged = params.onLockStateChanged;
    this.#scope = params.scope;
    this.#store = params.store;
  }

  public static async create(
    userDataDirectory: string,
    scope: CanonicalScopeV2,
    options?: PrivateVaultCreateOptionsV1,
  ): Promise<PrivateVaultService> {
    if (typeof userDataDirectory !== "string" || !userDataDirectory.trim()) {
      throw new TypeError("Private Vault userDataDirectory is required.");
    }
    const { LocalStateStore } = await import("@teyrin/local-state");
    const secureDirectory = join(userDataDirectory, "secure");
    const databasePath = join(secureDirectory, "private-vault.sqlite");
    const keyPath = join(secureDirectory, "private-vault-key.enc");
    const encryption = options?.keyProvider
      ? undefined
      : (options?.encryption ?? (await loadElectronSafeStorageAdapter()));
    const keyProvider =
      options?.keyProvider ??
      (await createVaultKeyProvider(keyPath, encryption!));
    const store = new LocalStateStore({
      databasePath,
      keyProvider,
      profileId: PRIVATE_VAULT_PROFILE_ID,
    });
    const loaded = store.readCurrent<PersistedVaultMetaV1>(
      PRIVATE_VAULT_META_TABLE,
      scope,
      PRIVATE_VAULT_META_RESOURCE_ID,
    );
    const meta = normalizePersistedMeta(loaded?.payload);
    return new PrivateVaultService({
      databasePath,
      keyPath,
      ...(encryption ? { encryption } : {}),
      ...(options?.keyProvider
        ? { customKeyProvider: options.keyProvider }
        : {}),
      LocalStateStore,
      meta,
      now: options?.now ?? (() => Date.now()),
      ...(options?.onLockStateChanged
        ? { onLockStateChanged: options.onLockStateChanged }
        : {}),
      scope,
      store,
    });
  }

  public getStatus(): PrivateVaultStatusV1 {
    this.#checkIdleAutoLock();
    const nowMs = this.#now();
    const remainingLockoutMs =
      this.#meta.lockoutUntilMs !== null && this.#meta.lockoutUntilMs > nowMs
        ? this.#meta.lockoutUntilMs - nowMs
        : 0;
    const unlocked = this.#meta.configured && this.#unlocked && !this.#closed;
    return {
      autoLockMinutes: this.#meta.autoLockMinutes,
      configured: this.#meta.configured,
      conversationCount: unlocked ? this.#meta.conversations.length : 0,
      failedAttempts: this.#meta.failedAttempts,
      lockedUntil:
        remainingLockoutMs > 0 && this.#meta.lockoutUntilMs !== null
          ? new Date(this.#meta.lockoutUntilMs).toISOString()
          : null,
      remainingLockoutMs,
      unlocked,
    };
  }

  public isUnlocked(): boolean {
    if (this.#closed) return false;
    this.#checkIdleAutoLock();
    return this.#meta.configured && this.#unlocked;
  }

  public setupPin(
    pin: string,
    autoLockMinutes: VaultAutoLockMinutes = DEFAULT_VAULT_AUTO_LOCK_MINUTES,
  ): PrivateVaultStatusV1 {
    this.#assertOpen();
    if (this.#meta.configured) {
      throw new PrivateVaultAuthError(
        "Private Vault PIN is already configured. Use changePin instead.",
        { code: "already_configured" },
      );
    }
    const validatedPin = validatePin(pin);
    const validatedMinutes = validateAutoLockMinutes(autoLockMinutes);
    const { hashHex, saltHex } = hashPin(validatedPin);
    this.#meta = {
      autoLockMinutes: validatedMinutes,
      configured: true,
      conversations: [],
      failedAttempts: 0,
      lockoutUntilMs: null,
      pinHashHex: hashHex,
      pinSaltHex: saltHex,
      schemaVersion: 1,
    };
    this.#persistMeta();
    this.#unlocked = true;
    this.#lastActivityMs = this.#now();
    this.#scheduleAutoLockTimer();
    const status = this.getStatus();
    this.#onLockStateChanged?.(status);
    return status;
  }

  public unlock(pin: string): PrivateVaultStatusV1 {
    this.#assertOpen();
    if (
      !this.#meta.configured ||
      !this.#meta.pinHashHex ||
      !this.#meta.pinSaltHex
    ) {
      throw new PrivateVaultAuthError("Private Vault is not configured yet.", {
        code: "not_configured",
      });
    }
    this.#assertNotLockedOut();
    const candidate = typeof pin === "string" ? pin.trim() : "";
    const matched =
      candidate.length >= PIN_MIN_LENGTH &&
      candidate.length <= PIN_MAX_LENGTH &&
      verifyPin(candidate, this.#meta.pinSaltHex, this.#meta.pinHashHex);
    if (!matched) {
      this.#recordFailedAttempt();
    }
    if (this.#meta.failedAttempts !== 0 || this.#meta.lockoutUntilMs !== null) {
      this.#meta = {
        ...this.#meta,
        failedAttempts: 0,
        lockoutUntilMs: null,
      };
      this.#persistMeta();
    }
    this.#unlocked = true;
    this.#lastActivityMs = this.#now();
    this.#scheduleAutoLockTimer();
    const status = this.getStatus();
    this.#onLockStateChanged?.(status);
    return status;
  }

  public lock(): PrivateVaultStatusV1 {
    const wasUnlocked = this.#unlocked;
    this.#clearAutoLockTimer();
    this.#unlocked = false;
    this.#lastActivityMs = null;
    const status = this.getStatus();
    if (wasUnlocked) {
      this.#onLockStateChanged?.(status);
    }
    return status;
  }

  public changePin(currentPin: string, newPin: string): PrivateVaultStatusV1 {
    this.#assertOpen();
    if (
      !this.#meta.configured ||
      !this.#meta.pinHashHex ||
      !this.#meta.pinSaltHex
    ) {
      throw new PrivateVaultAuthError("Private Vault is not configured yet.", {
        code: "not_configured",
      });
    }
    this.#assertNotLockedOut();
    const currentCandidate =
      typeof currentPin === "string" ? currentPin.trim() : "";
    const matched =
      currentCandidate.length >= PIN_MIN_LENGTH &&
      currentCandidate.length <= PIN_MAX_LENGTH &&
      verifyPin(currentCandidate, this.#meta.pinSaltHex, this.#meta.pinHashHex);
    if (!matched) {
      this.#recordFailedAttempt();
    }
    const validatedNewPin = validatePin(newPin);
    const { hashHex, saltHex } = hashPin(validatedNewPin);
    this.#meta = {
      ...this.#meta,
      failedAttempts: 0,
      lockoutUntilMs: null,
      pinHashHex: hashHex,
      pinSaltHex: saltHex,
    };
    this.#persistMeta();
    if (this.#unlocked) {
      this.touchActivity();
    }
    return this.getStatus();
  }

  public setAutoLockMinutes(
    minutes: VaultAutoLockMinutes,
  ): PrivateVaultStatusV1 {
    this.#assertUnlocked();
    const validated = validateAutoLockMinutes(minutes);
    this.#meta = {
      ...this.#meta,
      autoLockMinutes: validated,
    };
    this.#persistMeta();
    this.touchActivity();
    return this.getStatus();
  }

  public touchActivity(): void {
    if (!this.isUnlocked()) return;
    this.#lastActivityMs = this.#now();
    this.#scheduleAutoLockTimer();
  }

  public listConversations(): readonly PrivateVaultConversationSummaryV1[] {
    this.#assertUnlocked();
    this.touchActivity();
    return [...this.#meta.conversations]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((entry) => ({ ...entry }));
  }

  public getConversation(
    id: string,
  ): PrivateVaultConversationRecordV1 | undefined {
    this.#assertUnlocked();
    assertConversationId(id);
    this.touchActivity();
    const loaded = this.#store.readCurrent<PersistedVaultConversationPayloadV1>(
      PRIVATE_VAULT_CONVERSATION_TABLE,
      this.#scope,
      id,
    );
    const payload = loaded?.payload;
    if (
      !payload ||
      payload.deleted === true ||
      !Array.isArray(payload.messages)
    ) {
      return undefined;
    }
    return {
      createdAt: payload.createdAt ?? loaded.createdAt,
      id: payload.id,
      messages: payload.messages.map((message) => ({ ...message })),
      title: payload.title ?? "Private chat",
      updatedAt: payload.updatedAt ?? loaded.updatedAt,
    };
  }

  public saveConversation(
    record: PrivateVaultConversationInputV1,
  ): PrivateVaultConversationRecordV1 {
    this.#assertUnlocked();
    if (
      !record ||
      typeof record !== "object" ||
      !Array.isArray(record.messages)
    ) {
      throw new TypeError("Private vault conversation record is invalid.");
    }
    const id =
      record.id !== undefined
        ? assertConversationId(record.id)
        : `vault_${randomUUID()}`;
    this.touchActivity();
    const nowIso = new Date(this.#now()).toISOString();
    const existingSummary = this.#meta.conversations.find(
      (entry) => entry.id === id,
    );
    const messages: PrivateVaultMessageV1[] = record.messages.map((message) => {
      if (
        !message ||
        typeof message !== "object" ||
        (message.role !== "user" && message.role !== "assistant") ||
        typeof message.content !== "string"
      ) {
        throw new TypeError("Private vault conversation message is invalid.");
      }
      return {
        content: message.content,
        createdAt:
          typeof message.createdAt === "string" && message.createdAt.trim()
            ? message.createdAt
            : nowIso,
        id:
          typeof message.id === "string" && message.id.trim()
            ? message.id
            : `vault_msg_${randomUUID()}`,
        role: message.role,
        ...(message.sensitivity ? { sensitivity: message.sensitivity } : {}),
      };
    });

    const explicitTitle =
      typeof record.title === "string"
        ? sanitizeSingleLine(record.title, MAX_TITLE_LENGTH)
        : "";
    const title =
      explicitTitle ||
      existingSummary?.title ||
      deriveConversationTitle(messages);
    const createdAt =
      (typeof record.createdAt === "string" && record.createdAt.trim()
        ? record.createdAt
        : undefined) ??
      existingSummary?.createdAt ??
      nowIso;
    const updatedAt =
      typeof record.updatedAt === "string" && record.updatedAt.trim()
        ? record.updatedAt
        : nowIso;
    const preview = deriveConversationPreview(messages);

    const savedRecord: PrivateVaultConversationRecordV1 = {
      createdAt,
      id,
      messages,
      title,
      updatedAt,
    };
    const nextSummary: PersistedVaultIndexEntryV1 = {
      createdAt,
      id,
      messageCount: messages.length,
      preview,
      title,
      updatedAt,
    };
    const nextConversations = [
      nextSummary,
      ...this.#meta.conversations.filter((entry) => entry.id !== id),
    ];
    const nextMeta: PersistedVaultMetaV1 = {
      ...this.#meta,
      conversations: nextConversations,
    };

    this.#store.transaction((tx) => {
      tx.replaceCurrent<PersistedVaultConversationPayloadV1>({
        payload: {
          createdAt,
          id,
          messages,
          schemaVersion: 1,
          title,
          updatedAt,
        },
        resourceId: id,
        scope: this.#scope,
        table: PRIVATE_VAULT_CONVERSATION_TABLE,
      });
      tx.replaceCurrent<PersistedVaultMetaV1>({
        payload: nextMeta,
        resourceId: PRIVATE_VAULT_META_RESOURCE_ID,
        scope: this.#scope,
        table: PRIVATE_VAULT_META_TABLE,
      });
    });
    this.#meta = nextMeta;
    return savedRecord;
  }

  public deleteConversation(id: string): boolean {
    this.#assertUnlocked();
    assertConversationId(id);
    this.touchActivity();
    const exists = this.#meta.conversations.some((entry) => entry.id === id);
    if (!exists) return false;
    const nextMeta: PersistedVaultMetaV1 = {
      ...this.#meta,
      conversations: this.#meta.conversations.filter(
        (entry) => entry.id !== id,
      ),
    };
    this.#store.transaction((tx) => {
      tx.replaceCurrent<PersistedVaultConversationPayloadV1>({
        payload: {
          deleted: true,
          id,
          schemaVersion: 1,
        },
        resourceId: id,
        scope: this.#scope,
        table: PRIVATE_VAULT_CONVERSATION_TABLE,
      });
      tx.replaceCurrent<PersistedVaultMetaV1>({
        payload: nextMeta,
        resourceId: PRIVATE_VAULT_META_RESOURCE_ID,
        scope: this.#scope,
        table: PRIVATE_VAULT_META_TABLE,
      });
    });
    this.#meta = nextMeta;
    return true;
  }

  public renameConversation(
    id: string,
    title: string,
  ): PrivateVaultConversationRecordV1 {
    this.#assertUnlocked();
    assertConversationId(id);
    this.touchActivity();
    const cleanedTitle = sanitizeSingleLine(title, MAX_TITLE_LENGTH);
    if (!cleanedTitle) {
      throw new TypeError("Private vault conversation title is required.");
    }
    const existing = this.getConversation(id);
    if (!existing) {
      throw new TypeError("Private vault conversation was not found.");
    }
    const updatedAt = new Date(this.#now()).toISOString();
    const updatedRecord: PrivateVaultConversationRecordV1 = {
      ...existing,
      title: cleanedTitle,
      updatedAt,
    };
    const nextMeta: PersistedVaultMetaV1 = {
      ...this.#meta,
      conversations: this.#meta.conversations.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              title: cleanedTitle,
              updatedAt,
            }
          : entry,
      ),
    };
    this.#store.transaction((tx) => {
      tx.replaceCurrent<PersistedVaultConversationPayloadV1>({
        payload: {
          createdAt: updatedRecord.createdAt,
          id: updatedRecord.id,
          messages: updatedRecord.messages,
          schemaVersion: 1,
          title: updatedRecord.title,
          updatedAt: updatedRecord.updatedAt,
        },
        resourceId: id,
        scope: this.#scope,
        table: PRIVATE_VAULT_CONVERSATION_TABLE,
      });
      tx.replaceCurrent<PersistedVaultMetaV1>({
        payload: nextMeta,
        resourceId: PRIVATE_VAULT_META_RESOURCE_ID,
        scope: this.#scope,
        table: PRIVATE_VAULT_META_TABLE,
      });
    });
    this.#meta = nextMeta;
    return updatedRecord;
  }

  public resetVault(confirmText: string): PrivateVaultStatusV1 {
    this.#assertOpen();
    if (confirmText !== VAULT_RESET_CONFIRMATION_TEXT) {
      throw new PrivateVaultAuthError(
        `To reset Private Vault, type "${VAULT_RESET_CONFIRMATION_TEXT}" exactly.`,
        { code: "invalid_confirmation" },
      );
    }
    this.#clearAutoLockTimer();
    this.#unlocked = false;
    this.#lastActivityMs = null;

    // Close and cryptographically wipe the vault database and key file so no
    // prior encrypted vault chats or PIN hashes remain on disk.
    this.#store.close();
    rmSync(this.#databasePath, { force: true });
    rmSync(`${this.#databasePath}-wal`, { force: true });
    rmSync(`${this.#databasePath}-shm`, { force: true });

    let nextKeyProvider: LocalStateProfileKeyProvider;
    if (this.#customKeyProvider) {
      nextKeyProvider = this.#customKeyProvider;
    } else {
      rmSync(this.#keyPath, { force: true });
      if (!this.#encryption || !this.#encryption.isEncryptionAvailable()) {
        throw new Error("Secure storage is unavailable for Private Vault.");
      }
      const freshKey = randomBytes(32);
      mkdirSync(dirname(this.#keyPath), { recursive: true });
      writeFileSync(
        this.#keyPath,
        this.#encryption.encryptString(freshKey.toString("base64")),
      );
      nextKeyProvider = {
        getProfileKey: () => ({
          key: freshKey,
          keyId: PRIVATE_VAULT_PROFILE_ID,
        }),
      };
    }

    this.#store = new this.#LocalStateStore({
      databasePath: this.#databasePath,
      keyProvider: nextKeyProvider,
      profileId: PRIVATE_VAULT_PROFILE_ID,
    });
    this.#meta = createEmptyMeta();
    this.#persistMeta();

    const status = this.getStatus();
    this.#onLockStateChanged?.(status);
    return status;
  }

  public close(): void {
    this.#clearAutoLockTimer();
    this.#unlocked = false;
    this.#lastActivityMs = null;
    if (!this.#closed) {
      this.#closed = true;
      this.#store.close();
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new PrivateVaultLockedError("Private Vault has been closed.");
    }
  }

  #assertUnlocked(): void {
    this.#assertOpen();
    this.#checkIdleAutoLock();
    if (!this.#meta.configured || !this.#unlocked) {
      throw new PrivateVaultLockedError();
    }
  }

  #assertNotLockedOut(): void {
    const nowMs = this.#now();
    if (
      this.#meta.lockoutUntilMs !== null &&
      nowMs < this.#meta.lockoutUntilMs
    ) {
      const remainingLockoutMs = this.#meta.lockoutUntilMs - nowMs;
      const seconds = Math.max(1, Math.ceil(remainingLockoutMs / 1_000));
      throw new PrivateVaultAuthError(
        `Too many incorrect PIN attempts. Try again in ${seconds} seconds.`,
        {
          code: "locked_out",
          failedAttempts: this.#meta.failedAttempts,
          remainingLockoutMs,
        },
      );
    }
  }

  #recordFailedAttempt(): never {
    const nowMs = this.#now();
    const failedAttempts = this.#meta.failedAttempts + 1;
    let lockoutDurationMs = 0;
    if (failedAttempts >= LOCKOUT_THRESHOLD_ATTEMPTS) {
      const tierIndex = Math.min(
        failedAttempts - LOCKOUT_THRESHOLD_ATTEMPTS,
        LOCKOUT_SCHEDULE_MS.length - 1,
      );
      lockoutDurationMs = LOCKOUT_SCHEDULE_MS[tierIndex]!;
    }
    const lockoutUntilMs =
      lockoutDurationMs > 0 ? nowMs + lockoutDurationMs : null;
    this.#meta = {
      ...this.#meta,
      failedAttempts,
      lockoutUntilMs,
    };
    this.#persistMeta();
    if (lockoutDurationMs > 0) {
      const seconds = Math.ceil(lockoutDurationMs / 1_000);
      throw new PrivateVaultAuthError(
        `Incorrect PIN. Vault temporarily locked for ${seconds} seconds.`,
        {
          code: "locked_out",
          failedAttempts,
          remainingLockoutMs: lockoutDurationMs,
        },
      );
    }
    const remainingBeforeLockout = LOCKOUT_THRESHOLD_ATTEMPTS - failedAttempts;
    throw new PrivateVaultAuthError(
      `Incorrect PIN. ${remainingBeforeLockout} attempt${remainingBeforeLockout === 1 ? "" : "s"} remaining before temporary lockout.`,
      {
        code: "invalid_pin",
        failedAttempts,
        remainingLockoutMs: 0,
      },
    );
  }

  #checkIdleAutoLock(): void {
    if (!this.#unlocked || this.#lastActivityMs === null) return;
    const minutes = this.#meta.autoLockMinutes;
    if (minutes <= 0) return;
    const idleMs = this.#now() - this.#lastActivityMs;
    if (idleMs >= minutes * 60_000) {
      this.#clearAutoLockTimer();
      this.#unlocked = false;
      this.#lastActivityMs = null;
      this.#onLockStateChanged?.(this.getStatus());
    }
  }

  #scheduleAutoLockTimer(): void {
    this.#clearAutoLockTimer();
    if (!this.#unlocked || this.#closed) return;
    const minutes = this.#meta.autoLockMinutes;
    if (minutes <= 0) return;
    const delayMs = minutes * 60_000;
    const timer = setTimeout(() => {
      this.#checkIdleAutoLock();
    }, delayMs);
    timer.unref?.();
    this.#autoLockTimer = timer;
  }

  #clearAutoLockTimer(): void {
    if (this.#autoLockTimer) {
      clearTimeout(this.#autoLockTimer);
      this.#autoLockTimer = undefined;
    }
  }

  #persistMeta(): void {
    this.#store.transaction((tx) => {
      tx.replaceCurrent<PersistedVaultMetaV1>({
        payload: this.#meta,
        resourceId: PRIVATE_VAULT_META_RESOURCE_ID,
        scope: this.#scope,
        table: PRIVATE_VAULT_META_TABLE,
      });
    });
  }
}

function createEmptyMeta(): PersistedVaultMetaV1 {
  return {
    autoLockMinutes: DEFAULT_VAULT_AUTO_LOCK_MINUTES,
    configured: false,
    conversations: [],
    failedAttempts: 0,
    lockoutUntilMs: null,
    pinHashHex: null,
    pinSaltHex: null,
    schemaVersion: 1,
  };
}

function normalizePersistedMeta(
  raw: PersistedVaultMetaV1 | undefined,
): PersistedVaultMetaV1 {
  if (!raw || typeof raw !== "object") {
    return createEmptyMeta();
  }
  const autoLockMinutes = VAULT_AUTO_LOCK_OPTIONS.includes(
    raw.autoLockMinutes as VaultAutoLockMinutes,
  )
    ? (raw.autoLockMinutes as VaultAutoLockMinutes)
    : DEFAULT_VAULT_AUTO_LOCK_MINUTES;
  const pinHashHex =
    typeof raw.pinHashHex === "string" &&
    /^[0-9a-f]{128}$/u.test(raw.pinHashHex)
      ? raw.pinHashHex
      : null;
  const pinSaltHex =
    typeof raw.pinSaltHex === "string" && /^[0-9a-f]{32}$/u.test(raw.pinSaltHex)
      ? raw.pinSaltHex
      : null;
  const configured =
    raw.configured === true && pinHashHex !== null && pinSaltHex !== null;
  return {
    autoLockMinutes,
    configured,
    conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
    failedAttempts:
      typeof raw.failedAttempts === "number" &&
      Number.isSafeInteger(raw.failedAttempts) &&
      raw.failedAttempts >= 0
        ? raw.failedAttempts
        : 0,
    lockoutUntilMs:
      typeof raw.lockoutUntilMs === "number" &&
      Number.isFinite(raw.lockoutUntilMs)
        ? raw.lockoutUntilMs
        : null,
    pinHashHex,
    pinSaltHex,
    schemaVersion: 1,
  };
}

function validatePin(pin: string): string {
  if (typeof pin !== "string") {
    throw new PrivateVaultAuthError(
      `PIN must be ${PIN_MIN_LENGTH} to ${PIN_MAX_LENGTH} characters.`,
      { code: "invalid_pin_format" },
    );
  }
  const trimmed = pin.trim();
  if (trimmed.length < PIN_MIN_LENGTH || trimmed.length > PIN_MAX_LENGTH) {
    throw new PrivateVaultAuthError(
      `PIN must be ${PIN_MIN_LENGTH} to ${PIN_MAX_LENGTH} characters.`,
      { code: "invalid_pin_format" },
    );
  }
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) {
      throw new PrivateVaultAuthError("PIN contains unsupported characters.", {
        code: "invalid_pin_format",
      });
    }
  }
  return trimmed;
}

function validateAutoLockMinutes(minutes: unknown): VaultAutoLockMinutes {
  if (
    typeof minutes !== "number" ||
    !VAULT_AUTO_LOCK_OPTIONS.includes(minutes as VaultAutoLockMinutes)
  ) {
    throw new TypeError("Auto-lock minutes must be one of 5, 15, 30, or 0.");
  }
  return minutes as VaultAutoLockMinutes;
}

function hashPin(pin: string): {
  readonly hashHex: string;
  readonly saltHex: string;
} {
  const salt = randomBytes(PIN_SALT_BYTES);
  const derived = scryptSync(pin, salt, PIN_DERIVED_KEY_BYTES);
  return {
    hashHex: derived.toString("hex"),
    saltHex: salt.toString("hex"),
  };
}

function verifyPin(
  candidate: string,
  saltHex: string,
  storedHashHex: string,
): boolean {
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(storedHashHex, "hex");
  const derived = scryptSync(candidate, salt, expected.byteLength);
  if (derived.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(derived, expected);
}

function assertConversationId(id: string): string {
  if (typeof id !== "string" || !CONVERSATION_ID_PATTERN.test(id)) {
    throw new TypeError("Private conversation identifier is invalid.");
  }
  return id;
}

function sanitizeSingleLine(value: string, maxLength: number): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, maxLength);
}

function deriveConversationTitle(
  messages: readonly PrivateVaultMessageV1[],
): string {
  const firstUser = messages.find((message) => message.role === "user");
  const raw = firstUser?.content ?? messages[0]?.content ?? "";
  const cleaned = sanitizeSingleLine(raw, 80);
  return cleaned || "Private chat";
}

function deriveConversationPreview(
  messages: readonly PrivateVaultMessageV1[],
): string {
  const last = messages.at(-1);
  if (!last) return "";
  return sanitizeSingleLine(last.content, MAX_PREVIEW_LENGTH);
}

async function createVaultKeyProvider(
  keyPath: string,
  encryption: PrivateVaultEncryptionAdapterV1,
): Promise<LocalStateProfileKeyProvider> {
  if (!encryption.isEncryptionAvailable()) {
    throw new Error("Secure storage is unavailable for Private Vault.");
  }
  let key: Buffer;
  try {
    key = Buffer.from(
      encryption.decryptString(await readFile(keyPath)),
      "base64",
    );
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
    await mkdir(dirname(keyPath), { recursive: true });
    await writePrivateFile(
      keyPath,
      encryption.encryptString(key.toString("base64")),
    );
  }
  if (key.byteLength !== 32) {
    throw new Error("Stored Private Vault key is invalid.");
  }
  return {
    getProfileKey: () => ({ key, keyId: PRIVATE_VAULT_PROFILE_ID }),
  };
}

async function loadElectronSafeStorageAdapter(): Promise<PrivateVaultEncryptionAdapterV1> {
  const electron = await import("electron");
  const storage = electron.safeStorage;
  return {
    decryptString: (encrypted) => storage.decryptString(encrypted),
    encryptString: (plainText) => storage.encryptString(plainText),
    isEncryptionAvailable: () => Boolean(storage?.isEncryptionAvailable()),
  };
}
