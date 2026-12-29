/**
 * Wave 2 Phase D — 24/7 Cloud Chief of Staff Scheduled Briefings.
 *
 * Security & Privacy invariants:
 * 1. STRICT READ-ONLY SAFETY FLOOR: scheduled briefings NEVER invoke any
 *    mutating, write, send, delete, or purchase tool unattended. Only public
 *    weather via Open-Meteo (through `safeHttpsFetch` with 3xx redirect
 *    refusal) and strictly allowlisted read-only connector tools
 *    (`list_calendar_events`, `search_mail`, `search_gmail`, `list_issues`,
 *    `search_pages`, `list_charges`) may be invoked.
 * 2. Google CASA Tier 2 fail-closed gate: `google_workspace` connectors are
 *    rejected on configuration (`403 google_cloud_connectors_disabled`) and
 *    blocked at execution whenever `googleCloudEnabled !== true`.
 * 3. Active subscription enforcement (Finding 3): EVERY scheduled and manual
 *    briefing checks subscription entitlement BEFORE making ANY external HTTP
 *    call; expired, canceled, or refunded plans pause the briefing immediately
 *    with ZERO external requests.
 * 4. Encrypted Metadata & Runs at Rest (Finding 13): `cloud_briefings` stores
 *    `title`, `promptTemplate`, and `weatherLocation` encrypted under
 *    `encrypted_config_json` (AES-256-GCM HKDF bound to
 *    `(subscriptionId, ownerId, briefingId)`), and `cloud_briefing_runs`
 *    stores output markdown + title encrypted under `encrypted_content_json`
 *    with a 30-day retention cap purged in `runScheduled()`.
 * 5. Zero-Content Push Wakeups: completed briefings emit only a generic
 *    `"briefing_ready"` push with opaque `targetId: runId` scoped strictly to
 *    `(subscriptionId, ownerId)`.
 */

import type { ApnsSenderV1 } from "./apns.js";
import {
  MAX_CONNECTOR_RESPONSE_BYTES,
  containsHeaderBreak,
  defaultSingleSeatOwnerId,
  ensureFreshConnectorAccessToken,
  executeCloudConnectorTool,
  isCloudConnectorToolReadOnly,
  isMutatingToolName,
  isValidConnectorId,
  safeHttpsFetch,
  type CloudConnectorProviderKindV1,
  type CloudConnectorTokenStorageV1,
  type StoredCloudConnectorV1,
} from "./cloud-connectors.js";
import type { FcmSenderV1 } from "./fcm.js";
import {
  dispatchZeroContentPush,
  type PushDeviceStorageV1,
  type PushDispatchSummaryV1,
} from "./push.js";

export const MAX_CLOUD_BRIEFINGS_PER_SUBSCRIPTION = 10;
export const CLOUD_BRIEFING_RUN_RETENTION_DAYS = 30;
export const MAX_DUE_BRIEFINGS_PER_CRON_TICK = 200;
export const BRIEFING_CRON_BATCH_SIZE = 20;
export const BRIEFING_CRON_CONCURRENCY = 10;
export const BRIEFING_CLAIM_LEASE_MS = 5 * 60_000;
export const BRIEFING_RENEWAL_GRACE_MS = 14 * 24 * 60 * 60 * 1_000;
export const ENCRYPTED_BRIEFING_PLACEHOLDER_TITLE = "Encrypted briefing";

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_BRIEFING_MARKDOWN_CHARS = 32_000;
const MAX_CONNECTORS_PER_BRIEFING = 25;

export type CloudBriefingScheduleKindV1 = "daily" | "weekdays" | "weekly";
export type CloudBriefingRunStatusV1 =
  "completed" | "failed" | "partial" | "skipped";

export interface SubscriptionEntitlementStatusV1 {
  readonly active: boolean;
  readonly indeterminate?: boolean;
  readonly inGrace?: boolean;
  readonly paidThroughMs?: number;
  readonly reason?: string;
  readonly revoked?: boolean;
  readonly status: string;
  readonly transientError?: boolean;
}

export type SubscriptionEntitlementCheckerV1 = (
  subscriptionId: string,
) => Promise<SubscriptionEntitlementStatusV1>;

export type CloudBriefingSummarizerV1 = (input: {
  readonly focus: string;
  readonly rawDigest: string;
  readonly subscriptionId: string;
  readonly title: string;
}) => Promise<string | null>;

export interface StoredCloudBriefingV1 {
  readonly claimOwner?: string | null;
  readonly claimUntilMs?: number | null;
  readonly createdAt: string;
  readonly dayOfWeek: number | null;
  readonly enabled: boolean;
  readonly encryptedConfigJson: string | null;
  readonly hourUtc: number;
  readonly id: string;
  readonly includeConnectorIds: readonly string[];
  readonly includeWeather: boolean;
  readonly lastRunAt: string | null;
  readonly localHour: number;
  readonly localMinute: number;
  readonly minuteUtc: number;
  readonly nextRunAt: string;
  readonly ownerId: string;
  readonly pausedReason: string | null;
  readonly promptTemplate: string | null;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly subscriptionId: string;
  readonly timezone: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly weatherLocation: string | null;
}

export interface PublicCloudBriefingV1 {
  readonly createdAt: string;
  readonly dayOfWeek: number | null;
  readonly enabled: boolean;
  readonly hourUtc: number;
  readonly id: string;
  readonly includeConnectorIds: readonly string[];
  readonly includeWeather: boolean;
  readonly lastRunAt: string | null;
  readonly localHour: number;
  readonly localMinute: number;
  readonly minuteUtc: number;
  readonly nextRunAt: string;
  readonly pausedReason: string | null;
  readonly promptTemplate: string | null;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly timezone: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly weatherLocation: string | null;
}

export interface StoredCloudBriefingRunV1 {
  readonly briefingId: string;
  readonly createdAt: string;
  readonly encryptedContentJson: string;
  readonly expiresAt: string;
  readonly id: string;
  readonly ownerId: string;
  readonly status: CloudBriefingRunStatusV1;
  readonly subscriptionId: string;
  readonly summaryTitle: string;
}

export interface PublicCloudBriefingRunV1 {
  readonly briefingId: string;
  readonly contentMarkdown: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly runId: string;
  readonly status: CloudBriefingRunStatusV1;
  readonly title: string;
}

export interface CloudBriefingStorageV1
  extends CloudConnectorTokenStorageV1, PushDeviceStorageV1 {
  claimDueCloudBriefings?(input: {
    readonly claimOwner: string;
    readonly claimUntilIso: string;
    readonly limit: number;
    readonly nowIso: string;
  }): Promise<readonly StoredCloudBriefingV1[]>;
  createCloudBriefingRun?(run: StoredCloudBriefingRunV1): Promise<void>;
  deleteCloudBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<boolean>;
  deleteCloudBriefingRunsForBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<number>;
  getCloudBriefing?(
    subscriptionId: string,
    briefingId: string,
    ownerId?: string,
  ): Promise<StoredCloudBriefingV1 | undefined>;
  getSubscriptionPaidThrough?(
    subscriptionId: string,
  ): Promise<string | undefined>;
  listCloudBriefingRuns?(input: {
    readonly briefingId?: string;
    readonly limit: number;
    readonly nowIso: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
  }): Promise<readonly StoredCloudBriefingRunV1[]>;
  listCloudBriefings?(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredCloudBriefingV1[]>;
  listDueCloudBriefings?(
    nowIso: string,
    limit: number,
  ): Promise<readonly StoredCloudBriefingV1[]>;
  listSubscriptionsWithPausedCloudBriefings?(
    pausedReason: string,
    limit: number,
  ): Promise<readonly string[]>;
  pauseCloudBriefing?(input: {
    readonly briefingId: string;
    readonly ownerId?: string;
    readonly pausedReason: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void>;
  purgeExpiredCloudBriefingRuns?(nowIso: string): Promise<number>;
  resumePausedCloudBriefingsForSubscription?(
    subscriptionId: string,
    nowIso: string,
  ): Promise<number>;
  updateCloudBriefingSchedule?(input: {
    readonly briefingId: string;
    readonly claimOwner?: string;
    readonly lastRunAt: string;
    readonly nextRunAt: string;
    readonly ownerId?: string;
    readonly subscriptionId: string;
    readonly updatedAt: string;
  }): Promise<void>;
  upsertCloudBriefing?(record: StoredCloudBriefingV1): Promise<void>;
}

/**
 * Closed allowlist of read-only connector tools permitted during unattended
 * 24/7 Cloud Chief of Staff briefing execution.
 */
export const BRIEFING_ALLOWED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_calendar_events",
  "list_charges",
  "list_issues",
  "search_gmail",
  "search_mail",
  "search_pages",
]);

const CURATED_BRIEFING_TOOLS_BY_PROVIDER: Readonly<
  Record<Exclude<CloudConnectorProviderKindV1, "remote_mcp">, readonly string[]>
> = {
  github: ["list_issues"],
  google_workspace: ["list_calendar_events", "search_gmail"],
  linear: ["list_issues"],
  microsoft_365: ["list_calendar_events", "search_mail"],
  notion: ["search_pages"],
  stripe: ["list_charges"],
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const BRIEFING_HKDF_SALT = TEXT_ENCODER.encode(
  "teyrin-cloud-briefings-v1-salt",
);
const BRIEFING_CONFIG_HKDF_SALT = TEXT_ENCODER.encode(
  "teyrin-cloud-briefings-config-v1-salt",
);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(raw: string): Uint8Array<ArrayBuffer> {
  const binary = atob(raw);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function effectiveOwnerAadSegment(
  subscriptionId: string,
  ownerId?: string,
): string {
  const clean = ownerId?.trim() ?? "";
  if (!clean || clean === defaultSingleSeatOwnerId(subscriptionId)) return "";
  return `|${clean}`;
}

function buildBriefingRunAad(
  subscriptionId: string,
  runId: string,
  ownerId?: string,
): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(
    `v1|briefing_run|${subscriptionId}${effectiveOwnerAadSegment(subscriptionId, ownerId)}|${runId}`,
  );
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function buildBriefingConfigAad(
  subscriptionId: string,
  ownerId: string,
  briefingId: string,
): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(
    `v1|briefing_config|${subscriptionId}|${ownerId}|${briefingId}`,
  );
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

async function deriveAesGcmKey(
  masterKey: string,
  salt: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(masterKey),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: aad,
      name: "HKDF",
      salt,
    },
    baseKey,
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface DecryptedBriefingConfigV1 {
  readonly promptTemplate: string | null;
  readonly title: string;
  readonly weatherLocation: string | null;
}

export async function encryptBriefingConfig(input: {
  readonly briefingId: string;
  readonly masterKey: string;
  readonly ownerId: string;
  readonly promptTemplate: string | null;
  readonly subscriptionId: string;
  readonly title: string;
  readonly weatherLocation: string | null;
}): Promise<string> {
  const aad = buildBriefingConfigAad(
    input.subscriptionId,
    input.ownerId,
    input.briefingId,
  );
  const key = await deriveAesGcmKey(
    input.masterKey,
    BRIEFING_CONFIG_HKDF_SALT,
    aad,
  );
  const iv = globalThis.crypto.getRandomValues(
    new Uint8Array(new ArrayBuffer(12)),
  );
  const plaintext = JSON.stringify({
    promptTemplate: input.promptTemplate,
    title: input.title,
    weatherLocation: input.weatherLocation,
  });
  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
      tagLength: 128,
    },
    key,
    TEXT_ENCODER.encode(plaintext),
  );
  const combined = new Uint8Array(encryptedBuffer);
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  return JSON.stringify({
    ciphertextBase64: bytesToBase64(ciphertext),
    ivBase64: bytesToBase64(iv),
    schemaVersion: 1,
    tagBase64: bytesToBase64(tag),
  });
}

export async function decryptBriefingConfig(input: {
  readonly briefingId: string;
  readonly encryptedConfigJson: string;
  readonly masterKey: string;
  readonly ownerId: string;
  readonly subscriptionId: string;
}): Promise<DecryptedBriefingConfigV1> {
  const parsed = JSON.parse(input.encryptedConfigJson) as {
    readonly ciphertextBase64?: unknown;
    readonly ivBase64?: unknown;
    readonly schemaVersion?: unknown;
    readonly tagBase64?: unknown;
  };
  if (
    parsed.schemaVersion !== 1 ||
    typeof parsed.ciphertextBase64 !== "string" ||
    typeof parsed.ivBase64 !== "string" ||
    typeof parsed.tagBase64 !== "string"
  ) {
    throw new Error("Unsupported encrypted briefing config schema.");
  }
  const aad = buildBriefingConfigAad(
    input.subscriptionId,
    input.ownerId,
    input.briefingId,
  );
  const key = await deriveAesGcmKey(
    input.masterKey,
    BRIEFING_CONFIG_HKDF_SALT,
    aad,
  );
  const iv = base64ToBytes(parsed.ivBase64);
  const ciphertext = base64ToBytes(parsed.ciphertextBase64);
  const tag = base64ToBytes(parsed.tagBase64);
  const combined = new Uint8Array(
    new ArrayBuffer(ciphertext.byteLength + tag.byteLength),
  );
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.byteLength);
  const plainBuffer = await globalThis.crypto.subtle.decrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
      tagLength: 128,
    },
    key,
    combined,
  );
  const decoded = JSON.parse(TEXT_DECODER.decode(plainBuffer)) as {
    readonly promptTemplate?: unknown;
    readonly title?: unknown;
    readonly weatherLocation?: unknown;
  };
  if (typeof decoded.title !== "string" || !decoded.title.trim()) {
    throw new Error("Corrupted briefing config payload.");
  }
  return {
    promptTemplate:
      typeof decoded.promptTemplate === "string" &&
      decoded.promptTemplate.trim()
        ? decoded.promptTemplate
        : null,
    title: decoded.title,
    weatherLocation:
      typeof decoded.weatherLocation === "string" &&
      decoded.weatherLocation.trim()
        ? decoded.weatherLocation
        : null,
  };
}

export async function resolveStoredBriefingMetadata(
  row: StoredCloudBriefingV1,
  masterKey?: string,
): Promise<StoredCloudBriefingV1> {
  if (!row.encryptedConfigJson) {
    return row;
  }
  if (!masterKey || masterKey.length < 32) {
    return row;
  }
  const decrypted = await decryptBriefingConfig({
    briefingId: row.id,
    encryptedConfigJson: row.encryptedConfigJson,
    masterKey,
    ownerId: row.ownerId,
    subscriptionId: row.subscriptionId,
  });
  return {
    ...row,
    promptTemplate: decrypted.promptTemplate,
    title: decrypted.title,
    weatherLocation: decrypted.weatherLocation,
  };
}

export async function encryptBriefingRunContent(input: {
  readonly contentMarkdown: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly runId: string;
  readonly subscriptionId: string;
  readonly title?: string;
}): Promise<string> {
  const aad = buildBriefingRunAad(
    input.subscriptionId,
    input.runId,
    input.ownerId,
  );
  const key = await deriveAesGcmKey(input.masterKey, BRIEFING_HKDF_SALT, aad);
  const iv = globalThis.crypto.getRandomValues(
    new Uint8Array(new ArrayBuffer(12)),
  );
  const plaintext = JSON.stringify({
    contentMarkdown: input.contentMarkdown,
    ...(input.title ? { title: input.title } : {}),
  });
  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
      tagLength: 128,
    },
    key,
    TEXT_ENCODER.encode(plaintext),
  );
  const combined = new Uint8Array(encryptedBuffer);
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  return JSON.stringify({
    ciphertextBase64: bytesToBase64(ciphertext),
    ivBase64: bytesToBase64(iv),
    schemaVersion: 1,
    tagBase64: bytesToBase64(tag),
  });
}

export async function decryptBriefingRunPayload(input: {
  readonly encryptedContentJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly runId: string;
  readonly subscriptionId: string;
}): Promise<{ readonly contentMarkdown: string; readonly title?: string }> {
  const parsed = JSON.parse(input.encryptedContentJson) as {
    readonly ciphertextBase64?: unknown;
    readonly ivBase64?: unknown;
    readonly schemaVersion?: unknown;
    readonly tagBase64?: unknown;
  };
  if (
    parsed.schemaVersion !== 1 ||
    typeof parsed.ciphertextBase64 !== "string" ||
    typeof parsed.ivBase64 !== "string" ||
    typeof parsed.tagBase64 !== "string"
  ) {
    throw new Error("Unsupported encrypted briefing run schema.");
  }
  const aad = buildBriefingRunAad(
    input.subscriptionId,
    input.runId,
    input.ownerId,
  );
  const key = await deriveAesGcmKey(input.masterKey, BRIEFING_HKDF_SALT, aad);
  const iv = base64ToBytes(parsed.ivBase64);
  const ciphertext = base64ToBytes(parsed.ciphertextBase64);
  const tag = base64ToBytes(parsed.tagBase64);
  const combined = new Uint8Array(
    new ArrayBuffer(ciphertext.byteLength + tag.byteLength),
  );
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.byteLength);
  const plainBuffer = await globalThis.crypto.subtle.decrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
      tagLength: 128,
    },
    key,
    combined,
  );
  const decoded = JSON.parse(TEXT_DECODER.decode(plainBuffer)) as {
    readonly contentMarkdown?: unknown;
    readonly title?: unknown;
  };
  if (typeof decoded.contentMarkdown !== "string") {
    throw new Error("Corrupted briefing run payload.");
  }
  return {
    contentMarkdown: decoded.contentMarkdown,
    ...(typeof decoded.title === "string" && decoded.title.trim()
      ? { title: decoded.title }
      : {}),
  };
}

export async function decryptBriefingRunContent(input: {
  readonly encryptedContentJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly runId: string;
  readonly subscriptionId: string;
}): Promise<string> {
  const payload = await decryptBriefingRunPayload(input);
  return payload.contentMarkdown;
}

export function isValidBriefingId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "runs") return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(trimmed);
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed || trimmed.length > 80 || containsHeaderBreak(trimmed)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function toPublicCloudBriefingView(
  row: StoredCloudBriefingV1,
): PublicCloudBriefingV1 {
  return {
    createdAt: row.createdAt,
    dayOfWeek: row.dayOfWeek,
    enabled: row.enabled,
    hourUtc: row.hourUtc,
    id: row.id,
    includeConnectorIds: [...row.includeConnectorIds],
    includeWeather: row.includeWeather,
    lastRunAt: row.lastRunAt,
    localHour: row.localHour,
    localMinute: row.localMinute,
    minuteUtc: row.minuteUtc,
    nextRunAt: row.nextRunAt,
    pausedReason: row.pausedReason,
    promptTemplate: row.promptTemplate,
    scheduleKind: row.scheduleKind,
    timezone: row.timezone,
    title: row.title,
    updatedAt: row.updatedAt,
    weatherLocation: row.weatherLocation,
  };
}

export interface ValidatedCloudBriefingInputV1 {
  readonly dayOfWeek: number | null;
  readonly enabled: boolean;
  readonly hourUtc: number;
  readonly includeConnectorIds: readonly string[];
  readonly includeWeather: boolean;
  readonly localHour: number;
  readonly localMinute: number;
  readonly minuteUtc: number;
  readonly promptTemplate: string | null;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly timezone: string;
  readonly title: string;
  readonly weatherLocation: string | null;
}

export function validateCloudBriefingInput(raw: unknown):
  | { readonly ok: true; readonly value: ValidatedCloudBriefingInputV1 }
  | {
      readonly error: "invalid_briefing";
      readonly message: string;
      readonly ok: false;
    } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      error: "invalid_briefing",
      message: "Briefing configuration must be a JSON object.",
      ok: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawTitle = typeof obj["title"] === "string" ? obj["title"].trim() : "";
  if (!rawTitle || rawTitle.length > 120 || containsHeaderBreak(rawTitle)) {
    return {
      error: "invalid_briefing",
      message: "title must be a non-empty string up to 120 characters.",
      ok: false,
    };
  }

  const scheduleKind = obj["scheduleKind"];
  if (
    scheduleKind !== "daily" &&
    scheduleKind !== "weekdays" &&
    scheduleKind !== "weekly"
  ) {
    return {
      error: "invalid_briefing",
      message: "scheduleKind must be 'daily', 'weekdays', or 'weekly'.",
      ok: false,
    };
  }

  let timezone = "UTC";
  if (obj["timezone"] !== undefined && obj["timezone"] !== null) {
    if (typeof obj["timezone"] !== "string") {
      return {
        error: "invalid_briefing",
        message: "timezone must be an IANA timezone string.",
        ok: false,
      };
    }
    const tz = obj["timezone"].trim();
    if (tz.length > 80 || containsHeaderBreak(tz)) {
      return {
        error: "invalid_briefing",
        message: "timezone must be at most 80 characters.",
        ok: false,
      };
    }
    if (tz && !isValidIanaTimeZone(tz)) {
      return {
        error: "invalid_briefing",
        message: "timezone must be a valid IANA timezone (e.g. Europe/London).",
        ok: false,
      };
    }
    timezone = tz || "UTC";
  }

  const hasLocalHour =
    obj["localHour"] !== undefined && obj["localHour"] !== null;
  const hasLocalMinute =
    obj["localMinute"] !== undefined && obj["localMinute"] !== null;
  const hasHourUtc = obj["hourUtc"] !== undefined && obj["hourUtc"] !== null;
  const hasMinuteUtc =
    obj["minuteUtc"] !== undefined && obj["minuteUtc"] !== null;

  let localHour: number;
  let localMinute: number;
  if (hasLocalHour || hasLocalMinute) {
    const rawHour = hasLocalHour ? obj["localHour"] : obj["hourUtc"];
    const rawMinute = hasLocalMinute ? obj["localMinute"] : obj["minuteUtc"];
    if (
      typeof rawHour !== "number" ||
      !Number.isInteger(rawHour) ||
      rawHour < 0 ||
      rawHour > 23
    ) {
      return {
        error: "invalid_briefing",
        message: "localHour must be an integer between 0 and 23.",
        ok: false,
      };
    }
    if (
      typeof rawMinute !== "number" ||
      !Number.isInteger(rawMinute) ||
      rawMinute < 0 ||
      rawMinute > 59
    ) {
      return {
        error: "invalid_briefing",
        message: "localMinute must be an integer between 0 and 59.",
        ok: false,
      };
    }
    localHour = rawHour;
    localMinute = rawMinute;
  } else if (hasHourUtc || hasMinuteUtc) {
    const hourUtc = obj["hourUtc"];
    if (
      typeof hourUtc !== "number" ||
      !Number.isInteger(hourUtc) ||
      hourUtc < 0 ||
      hourUtc > 23
    ) {
      return {
        error: "invalid_briefing",
        message: "hourUtc must be an integer between 0 and 23.",
        ok: false,
      };
    }
    const minuteUtc = obj["minuteUtc"];
    if (
      typeof minuteUtc !== "number" ||
      !Number.isInteger(minuteUtc) ||
      minuteUtc < 0 ||
      minuteUtc > 59
    ) {
      return {
        error: "invalid_briefing",
        message: "minuteUtc must be an integer between 0 and 59.",
        ok: false,
      };
    }
    localHour = hourUtc;
    localMinute = minuteUtc;
  } else {
    return {
      error: "invalid_briefing",
      message: "Provide localHour/localMinute (or legacy hourUtc/minuteUtc).",
      ok: false,
    };
  }

  let dayOfWeek: number | null = null;
  if (obj["dayOfWeek"] !== undefined && obj["dayOfWeek"] !== null) {
    if (
      typeof obj["dayOfWeek"] !== "number" ||
      !Number.isInteger(obj["dayOfWeek"]) ||
      obj["dayOfWeek"] < 0 ||
      obj["dayOfWeek"] > 6
    ) {
      return {
        error: "invalid_briefing",
        message:
          "dayOfWeek must be an integer between 0 (Sunday) and 6 (Saturday).",
        ok: false,
      };
    }
    dayOfWeek = obj["dayOfWeek"];
  }
  if (scheduleKind === "weekly" && dayOfWeek === null) {
    dayOfWeek = 1; // Default Monday
  } else if (scheduleKind !== "weekly") {
    dayOfWeek = null;
  }

  let enabled = true;
  if (obj["enabled"] !== undefined) {
    if (typeof obj["enabled"] !== "boolean") {
      return {
        error: "invalid_briefing",
        message: "enabled must be a boolean.",
        ok: false,
      };
    }
    enabled = obj["enabled"];
  }

  let includeWeather = false;
  if (obj["includeWeather"] !== undefined) {
    if (typeof obj["includeWeather"] !== "boolean") {
      return {
        error: "invalid_briefing",
        message: "includeWeather must be a boolean.",
        ok: false,
      };
    }
    includeWeather = obj["includeWeather"];
  }

  let weatherLocation: string | null = null;
  if (obj["weatherLocation"] !== undefined && obj["weatherLocation"] !== null) {
    if (typeof obj["weatherLocation"] !== "string") {
      return {
        error: "invalid_briefing",
        message: "weatherLocation must be a string up to 120 characters.",
        ok: false,
      };
    }
    const loc = obj["weatherLocation"].trim();
    if (loc.length > 120 || containsHeaderBreak(loc)) {
      return {
        error: "invalid_briefing",
        message: "weatherLocation must be at most 120 characters.",
        ok: false,
      };
    }
    weatherLocation = loc || null;
  }

  let promptTemplate: string | null = null;
  if (obj["promptTemplate"] !== undefined && obj["promptTemplate"] !== null) {
    if (typeof obj["promptTemplate"] !== "string") {
      return {
        error: "invalid_briefing",
        message: "promptTemplate must be a string up to 1000 characters.",
        ok: false,
      };
    }
    const trimmedPrompt = obj["promptTemplate"].trim();
    if (trimmedPrompt.length > 1_000) {
      return {
        error: "invalid_briefing",
        message: "promptTemplate must be at most 1000 characters.",
        ok: false,
      };
    }
    promptTemplate = trimmedPrompt || null;
  }

  const includeConnectorIds: string[] = [];
  if (
    obj["includeConnectorIds"] !== undefined &&
    obj["includeConnectorIds"] !== null
  ) {
    if (!Array.isArray(obj["includeConnectorIds"])) {
      return {
        error: "invalid_briefing",
        message: "includeConnectorIds must be an array of connector IDs.",
        ok: false,
      };
    }
    if (obj["includeConnectorIds"].length > MAX_CONNECTORS_PER_BRIEFING) {
      return {
        error: "invalid_briefing",
        message: `At most ${MAX_CONNECTORS_PER_BRIEFING} connectors can be included in a briefing.`,
        ok: false,
      };
    }
    const seen = new Set<string>();
    for (const item of obj["includeConnectorIds"]) {
      if (typeof item !== "string") {
        return {
          error: "invalid_briefing",
          message:
            "Each entry in includeConnectorIds must be a valid connector ID.",
          ok: false,
        };
      }
      const normalized = item.trim().toLowerCase();
      if (!isValidConnectorId(normalized)) {
        return {
          error: "invalid_briefing",
          message: `Invalid connector ID '${item.slice(0, 48)}' in includeConnectorIds.`,
          ok: false,
        };
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        includeConnectorIds.push(normalized);
      }
    }
  }

  return {
    ok: true,
    value: {
      dayOfWeek,
      enabled,
      hourUtc: localHour,
      includeConnectorIds,
      includeWeather,
      localHour,
      localMinute,
      minuteUtc: localMinute,
      promptTemplate,
      scheduleKind,
      timezone,
      title: rawTitle,
      weatherLocation,
    },
  };
}

function getZonedDateTimeParts(
  ms: number,
  timeZone: string,
): {
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly month: number;
  readonly second: number;
  readonly year: number;
} {
  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(new Date(ms));
  const num = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
  return {
    day: num("day"),
    hour: num("hour") % 24,
    minute: num("minute"),
    month: num("month"),
    second: num("second"),
    year: num("year"),
  };
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = getZonedDateTimeParts(utcMs, timeZone);
  const asUtcMs = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
    0,
  );
  const flooredUtcMs = Math.floor(utcMs / 1_000) * 1_000;
  return asUtcMs - flooredUtcMs;
}

function matchesLocalWallTime(
  utcMs: number,
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  const p = getZonedDateTimeParts(utcMs, timeZone);
  return (
    p.year === year &&
    p.month === month &&
    p.day === day &&
    p.hour === hour &&
    p.minute === minute
  );
}

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const initialOff = getTimeZoneOffsetMs(guessUtc, timeZone);
  const approxUtc = guessUtc - initialOff;
  const probeWindowMs = 3 * 3_600_000;
  const preOff = getTimeZoneOffsetMs(approxUtc - probeWindowMs, timeZone);
  const midOff = getTimeZoneOffsetMs(approxUtc, timeZone);
  const postOff = getTimeZoneOffsetMs(approxUtc + probeWindowMs, timeZone);
  const offsets = new Set<number>([preOff, midOff, postOff]);

  const exactMatches: number[] = [];
  for (const off of offsets) {
    const candidate = guessUtc - off;
    if (
      matchesLocalWallTime(candidate, timeZone, year, month, day, hour, minute)
    ) {
      exactMatches.push(candidate);
    }
  }
  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) => a - b);
    // On normal days there is 1 exact match; on fall-back ambiguous times,
    // pick the earliest occurrence so a daily schedule never fires twice.
    return exactMatches[0]!;
  }
  // Spring-forward skipped hour: fire immediately after the DST jump on the
  // same local calendar date using the pre-transition offset.
  return guessUtc - preOff;
}

/**
 * Computes the next scheduled UTC ISO timestamp from a local wall-clock time
 * `(localHour, localMinute)` in an IANA `timezone` (default `"UTC"`),
 * accurately tracking DST spring-forward and fall-back transitions.
 */
export function computeNextBriefingRunIso(input: {
  readonly afterMs: number;
  readonly dayOfWeek: number | null;
  readonly hourUtc?: number;
  readonly localHour?: number;
  readonly localMinute?: number;
  readonly minuteUtc?: number;
  readonly scheduleKind: CloudBriefingScheduleKindV1;
  readonly timezone?: string;
}): string {
  const targetHour = input.localHour ?? input.hourUtc ?? 7;
  const targetMinute = input.localMinute ?? input.minuteUtc ?? 0;
  const requestedTz = input.timezone?.trim() || "UTC";
  const timeZone = isValidIanaTimeZone(requestedTz) ? requestedTz : "UTC";

  const localNow = getZonedDateTimeParts(input.afterMs, timeZone);
  const targetDow =
    input.dayOfWeek !== null && input.dayOfWeek >= 0 && input.dayOfWeek <= 6
      ? input.dayOfWeek
      : 1;

  for (let dayOffset = 0; dayOffset <= 14; dayOffset += 1) {
    const calDate = new Date(
      Date.UTC(localNow.year, localNow.month - 1, localNow.day + dayOffset),
    );
    const y = calDate.getUTCFullYear();
    const m = calDate.getUTCMonth() + 1;
    const d = calDate.getUTCDate();
    const dow = calDate.getUTCDay();

    if (input.scheduleKind === "weekdays" && (dow === 0 || dow === 6)) {
      continue;
    }
    if (input.scheduleKind === "weekly" && dow !== targetDow) {
      continue;
    }

    const candidateUtcMs = zonedWallTimeToUtcMs(
      y,
      m,
      d,
      targetHour,
      targetMinute,
      timeZone,
    );
    if (candidateUtcMs > input.afterMs) {
      return new Date(candidateUtcMs).toISOString();
    }
  }

  return new Date(input.afterMs + DAY_MS).toISOString();
}

export function isLikelyGoogleWorkspaceConnectorId(
  connectorId: string,
): boolean {
  const clean = connectorId.trim().toLowerCase();
  return (
    clean === "google_workspace" ||
    clean === "google-workspace" ||
    clean.startsWith("google_workspace_") ||
    clean.startsWith("google-workspace-")
  );
}

function describeWmoWeatherCode(code: number | undefined): string {
  switch (code) {
    case 0:
      return "Clear sky";
    case 1:
      return "Mainly clear";
    case 2:
      return "Partly cloudy";
    case 3:
      return "Overcast";
    case 45:
    case 48:
      return "Fog";
    case 51:
    case 53:
    case 55:
      return "Drizzle";
    case 56:
    case 57:
      return "Freezing drizzle";
    case 61:
    case 63:
    case 65:
      return "Rain";
    case 66:
    case 67:
      return "Freezing rain";
    case 71:
    case 73:
    case 75:
    case 77:
      return "Snow";
    case 80:
    case 81:
    case 82:
      return "Rain showers";
    case 85:
    case 86:
      return "Snow showers";
    case 95:
    case 96:
    case 99:
      return "Thunderstorm";
    default:
      return "Mixed conditions";
  }
}

function sanitizeInlineMarkdown(value: string, maxLen = 200): string {
  return value
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLen);
}

export async function fetchOpenMeteoWeatherSummary(input: {
  readonly fetcher: typeof fetch;
  readonly location: string;
}): Promise<
  | { readonly markdown: string; readonly ok: true }
  | { readonly error: string; readonly ok: false }
> {
  const cleanLocation = input.location.trim();
  if (!cleanLocation) {
    return { error: "No weather location configured.", ok: false };
  }

  const geocodeUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanLocation)}&count=1&language=en&format=json`;
  let geoRes: Response;
  try {
    geoRes = await safeHttpsFetch(
      geocodeUrl,
      { headers: { Accept: "application/json" }, method: "GET" },
      input.fetcher,
    );
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message.slice(0, 160)
          : "Weather geocoding lookup failed.",
      ok: false,
    };
  }
  if (!geoRes.ok) {
    return {
      error: `Weather geocoding returned HTTP ${geoRes.status}.`,
      ok: false,
    };
  }

  let geoJson: {
    readonly results?: readonly {
      readonly admin1?: unknown;
      readonly country?: unknown;
      readonly latitude?: unknown;
      readonly longitude?: unknown;
      readonly name?: unknown;
    }[];
  };
  try {
    geoJson = (await geoRes.json()) as typeof geoJson;
  } catch {
    return { error: "Weather geocoding returned unreadable data.", ok: false };
  }
  const hit = geoJson.results?.[0];
  if (
    !hit ||
    typeof hit.latitude !== "number" ||
    typeof hit.longitude !== "number" ||
    !Number.isFinite(hit.latitude) ||
    !Number.isFinite(hit.longitude)
  ) {
    return {
      error: `Could not find weather coordinates for "${sanitizeInlineMarkdown(cleanLocation, 80)}".`,
      ok: false,
    };
  }

  const labelParts = [
    typeof hit.name === "string" ? hit.name : cleanLocation,
    typeof hit.admin1 === "string" ? hit.admin1 : undefined,
    typeof hit.country === "string" ? hit.country : undefined,
  ].filter((p): p is string => Boolean(p && p.trim()));
  const placeLabel = sanitizeInlineMarkdown(labelParts.join(", "), 120);

  const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(hit.latitude))}&longitude=${encodeURIComponent(String(hit.longitude))}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=1&timezone=auto`;
  let forecastRes: Response;
  try {
    forecastRes = await safeHttpsFetch(
      forecastUrl,
      { headers: { Accept: "application/json" }, method: "GET" },
      input.fetcher,
    );
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message.slice(0, 160)
          : "Weather forecast lookup failed.",
      ok: false,
    };
  }
  if (!forecastRes.ok) {
    return {
      error: `Weather forecast returned HTTP ${forecastRes.status}.`,
      ok: false,
    };
  }

  let forecast: {
    readonly current?: {
      readonly apparent_temperature?: unknown;
      readonly temperature_2m?: unknown;
      readonly weather_code?: unknown;
      readonly wind_speed_10m?: unknown;
    };
    readonly daily?: {
      readonly precipitation_probability_max?: readonly unknown[];
      readonly temperature_2m_max?: readonly unknown[];
      readonly temperature_2m_min?: readonly unknown[];
    };
  };
  try {
    forecast = (await forecastRes.json()) as typeof forecast;
  } catch {
    return { error: "Weather forecast returned unreadable data.", ok: false };
  }

  const temp =
    typeof forecast.current?.temperature_2m === "number"
      ? forecast.current.temperature_2m
      : undefined;
  const feelsLike =
    typeof forecast.current?.apparent_temperature === "number"
      ? forecast.current.apparent_temperature
      : undefined;
  const weatherCode =
    typeof forecast.current?.weather_code === "number"
      ? forecast.current.weather_code
      : undefined;
  const wind =
    typeof forecast.current?.wind_speed_10m === "number"
      ? forecast.current.wind_speed_10m
      : undefined;
  const high =
    typeof forecast.daily?.temperature_2m_max?.[0] === "number"
      ? forecast.daily.temperature_2m_max[0]
      : undefined;
  const low =
    typeof forecast.daily?.temperature_2m_min?.[0] === "number"
      ? forecast.daily.temperature_2m_min[0]
      : undefined;
  const rainChance =
    typeof forecast.daily?.precipitation_probability_max?.[0] === "number"
      ? forecast.daily.precipitation_probability_max[0]
      : undefined;

  const lines: string[] = [
    `- **Location:** ${placeLabel}`,
    `- **Conditions:** ${describeWmoWeatherCode(weatherCode)}${temp !== undefined ? ` (${temp.toFixed(1)}°C${feelsLike !== undefined ? `, feels like ${feelsLike.toFixed(1)}°C` : ""})` : ""}`,
  ];
  if (high !== undefined || low !== undefined) {
    lines.push(
      `- **Today's range:** ${low !== undefined ? `${low.toFixed(1)}°C` : "—"} to ${high !== undefined ? `${high.toFixed(1)}°C` : "—"}`,
    );
  }
  const extras: string[] = [];
  if (rainChance !== undefined)
    extras.push(`Rain chance ${Math.round(rainChance)}%`);
  if (wind !== undefined) extras.push(`Wind ${Math.round(wind)} km/h`);
  if (extras.length > 0) {
    lines.push(`- **Details:** ${extras.join(" · ")}`);
  }
  return { markdown: lines.join("\n"), ok: true };
}

interface FormattedConnectorToolResultV1 {
  readonly markdown: string;
  readonly ok: boolean;
}

function looksLikeRawJsonText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('{"') ||
    trimmed.startsWith('[{"')
  );
}

function unwrapMcpPayload(parsed: unknown): {
  readonly kind: "json" | "text" | "unrecognised";
  readonly text?: string;
  readonly value?: unknown;
} {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "json", value: parsed };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj["jsonrpc"] !== "2.0" ||
    !obj["result"] ||
    typeof obj["result"] !== "object" ||
    Array.isArray(obj["result"])
  ) {
    return { kind: "json", value: parsed };
  }
  const result = obj["result"] as Record<string, unknown>;
  if (result["structuredContent"] !== undefined) {
    return { kind: "json", value: result["structuredContent"] };
  }
  if (
    Array.isArray(result["events"]) ||
    Array.isArray(result["items"]) ||
    Array.isArray(result["value"]) ||
    Array.isArray(result["messages"])
  ) {
    return { kind: "json", value: result };
  }
  if (Array.isArray(result["content"])) {
    const texts = (result["content"] as readonly unknown[])
      .map((part) =>
        part &&
        typeof part === "object" &&
        typeof (part as Record<string, unknown>)["text"] === "string"
          ? ((part as Record<string, unknown>)["text"] as string).trim()
          : "",
      )
      .filter(Boolean);
    if (texts.length === 0) {
      return { kind: "unrecognised" };
    }
    const joined = texts.join("\n").trim();
    try {
      return { kind: "json", value: JSON.parse(joined) };
    } catch {
      if (looksLikeRawJsonText(joined)) {
        return { kind: "unrecognised" };
      }
      return { kind: "text", text: joined };
    }
  }
  return { kind: "unrecognised" };
}

function extractCalendarEventCollection(
  value: unknown,
): readonly Record<string, unknown>[] | undefined {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  }
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of ["value", "items", "events"] as const) {
    const arr = obj[key];
    if (Array.isArray(arr)) {
      return arr.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      );
    }
  }
  // Single event object returned directly (e.g. MCP single-event JSON)
  const hasTitle =
    typeof obj["subject"] === "string" ||
    typeof obj["summary"] === "string" ||
    typeof obj["title"] === "string";
  const hasStart =
    obj["start"] !== undefined ||
    typeof obj["startTime"] === "string" ||
    typeof obj["start_time"] === "string" ||
    typeof obj["when"] === "string" ||
    typeof obj["time"] === "string";
  if (hasTitle && hasStart) {
    return [obj];
  }
  return undefined;
}

function formatTruncatedBulletList<T>(
  items: readonly T[],
  limit: number,
  formatItem: (item: T) => string,
): string {
  const shown = items.slice(0, limit).map(formatItem);
  const omitted = items.length - shown.length;
  if (omitted > 0) {
    shown.push(`- … and ${omitted} more.`);
  }
  return shown.join("\n");
}

function formatReadableLinesAsBullets(text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/^[-*•]\s*/u, "").trim())
    .filter(Boolean);
  return formatTruncatedBulletList(
    lines,
    10,
    (line) => `- ${sanitizeInlineMarkdown(line, 220)}`,
  );
}

function formatCalendarEventLine(ev: Record<string, unknown>): string {
  const title = sanitizeInlineMarkdown(
    String(
      ev["subject"] ??
        ev["summary"] ??
        ev["title"] ??
        ev["name"] ??
        "Untitled event",
    ),
    120,
  );
  const startField = ev["start"];
  let rawWhen: string;
  if (typeof startField === "string") {
    rawWhen = startField;
  } else if (
    startField &&
    typeof startField === "object" &&
    !Array.isArray(startField)
  ) {
    const startObj = startField as Record<string, unknown>;
    rawWhen = String(startObj["dateTime"] ?? startObj["date"] ?? "");
  } else {
    rawWhen = String(
      ev["startTime"] ?? ev["start_time"] ?? ev["when"] ?? ev["time"] ?? "",
    );
  }
  const when = sanitizeInlineMarkdown(rawWhen, 48);
  return `- **${title}**${when ? ` (${when})` : ""}`;
}

function formatConnectorToolMarkdown(
  providerKind: CloudConnectorProviderKindV1,
  toolName: string,
  rawContent: string,
): FormattedConnectorToolResultV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    // NEVER dump truncated raw JSON syntax into a briefing!
    if (looksLikeRawJsonText(rawContent)) {
      return {
        markdown:
          toolName === "list_calendar_events"
            ? "- Could not read calendar events from this connector."
            : "- Could not read structured updates from this connector.",
        ok: false,
      };
    }
    const snippet = sanitizeInlineMarkdown(rawContent, 240);
    if (!snippet) {
      return {
        markdown:
          toolName === "list_calendar_events"
            ? "- Could not read calendar events from this connector."
            : "- Could not read updates from this connector.",
        ok: false,
      };
    }
    return {
      markdown: formatReadableLinesAsBullets(rawContent),
      ok: true,
    };
  }

  const unwrapped =
    providerKind === "remote_mcp"
      ? unwrapMcpPayload(parsed)
      : { kind: "json" as const, value: parsed };

  if (unwrapped.kind === "unrecognised") {
    return {
      markdown:
        toolName === "list_calendar_events"
          ? "- Could not read calendar events from this connector."
          : "- Could not read structured updates from this connector.",
      ok: false,
    };
  }

  if (unwrapped.kind === "text") {
    const formatted = formatReadableLinesAsBullets(unwrapped.text ?? "");
    if (!formatted) {
      return {
        markdown:
          toolName === "list_calendar_events"
            ? "- Could not read calendar events from this connector."
            : "- Could not read updates from this connector.",
        ok: false,
      };
    }
    return { markdown: formatted, ok: true };
  }

  const data = unwrapped.value;

  if (toolName === "list_calendar_events") {
    const events = extractCalendarEventCollection(data);
    if (!events) {
      return {
        markdown: "- Could not read calendar events from this connector.",
        ok: false,
      };
    }
    if (events.length === 0) {
      return {
        markdown: "- No upcoming events in the next 24 hours.",
        ok: true,
      };
    }
    return {
      markdown: formatTruncatedBulletList(events, 8, formatCalendarEventLine),
      ok: true,
    };
  }

  if (toolName === "search_mail" || toolName === "search_gmail") {
    const obj =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : undefined;
    const messages = Array.isArray(obj?.["value"])
      ? (obj["value"] as readonly Record<string, unknown>[])
      : Array.isArray(obj?.["messages"])
        ? (obj["messages"] as readonly Record<string, unknown>[])
        : Array.isArray(data)
          ? (data as readonly Record<string, unknown>[])
          : undefined;
    if (!messages) {
      return {
        markdown: "- Could not read messages from this connector.",
        ok: false,
      };
    }
    if (messages.length === 0) {
      return { markdown: "- No recent messages found.", ok: true };
    }
    return {
      markdown: formatTruncatedBulletList(messages, 6, (msg) => {
        const subject = sanitizeInlineMarkdown(
          String(msg["subject"] ?? "(No subject)"),
          120,
        );
        const fromField = msg["from"];
        const fromText =
          typeof fromField === "string"
            ? fromField
            : typeof fromField === "object" && fromField !== null
              ? String(
                  (
                    (fromField as Record<string, unknown>)["emailAddress"] as
                      Record<string, unknown> | undefined
                  )?.["address"] ??
                    (
                      (fromField as Record<string, unknown>)["emailAddress"] as
                        Record<string, unknown> | undefined
                    )?.["name"] ??
                    "",
                )
              : "";
        const cleanFrom = sanitizeInlineMarkdown(fromText, 80);
        return `- **${subject}**${cleanFrom ? ` — ${cleanFrom}` : ""}`;
      }),
      ok: true,
    };
  }

  if (toolName === "list_issues") {
    if (providerKind === "linear") {
      const linearData = (
        data as {
          readonly data?: {
            readonly issueSearch?: {
              readonly nodes?: readonly Record<string, unknown>[];
            };
            readonly issues?: {
              readonly nodes?: readonly Record<string, unknown>[];
            };
          };
        }
      )?.data;
      const nodes = Array.isArray(linearData?.issues?.nodes)
        ? linearData.issues.nodes
        : Array.isArray(linearData?.issueSearch?.nodes)
          ? linearData.issueSearch.nodes
          : undefined;
      if (!nodes) {
        return {
          markdown: "- Could not read Linear issues from this connector.",
          ok: false,
        };
      }
      if (nodes.length === 0) {
        return { markdown: "- No open Linear issues found.", ok: true };
      }
      return {
        markdown: formatTruncatedBulletList(nodes, 8, (issue) => {
          const id = sanitizeInlineMarkdown(
            String(issue["identifier"] ?? ""),
            24,
          );
          const title = sanitizeInlineMarkdown(
            String(issue["title"] ?? "Issue"),
            120,
          );
          const stateObj = issue["state"] as
            Record<string, unknown> | undefined;
          const state = sanitizeInlineMarkdown(
            String(stateObj?.["name"] ?? ""),
            40,
          );
          return `- ${id ? `**${id}** ` : ""}${title}${state ? ` [${state}]` : ""}`;
        }),
        ok: true,
      };
    }

    const obj =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : undefined;
    const items = Array.isArray(data)
      ? (data as readonly Record<string, unknown>[])
      : Array.isArray(obj?.["items"])
        ? (obj["items"] as readonly Record<string, unknown>[])
        : Array.isArray(obj?.["issues"])
          ? (obj["issues"] as readonly Record<string, unknown>[])
          : undefined;
    if (!items) {
      return {
        markdown: "- Could not read issues from this connector.",
        ok: false,
      };
    }
    if (items.length === 0) {
      return {
        markdown:
          providerKind === "github"
            ? "- No open GitHub issues found."
            : "- No open issues found.",
        ok: true,
      };
    }
    return {
      markdown: formatTruncatedBulletList(items, 8, (issue) => {
        const num =
          issue["number"] !== undefined ? `#${String(issue["number"])} ` : "";
        const title = sanitizeInlineMarkdown(
          String(issue["title"] ?? "Issue"),
          120,
        );
        const state = sanitizeInlineMarkdown(String(issue["state"] ?? ""), 24);
        return `- ${num}**${title}**${state ? ` (${state})` : ""}`;
      }),
      ok: true,
    };
  }

  if (toolName === "search_pages") {
    const results = (
      data as { readonly results?: readonly Record<string, unknown>[] }
    )?.results;
    if (!Array.isArray(results)) {
      return {
        markdown: "- Could not read Notion pages from this connector.",
        ok: false,
      };
    }
    if (results.length === 0) {
      return { markdown: "- No recent Notion pages found.", ok: true };
    }
    return {
      markdown: formatTruncatedBulletList(results, 6, (page) => {
        const id = sanitizeInlineMarkdown(String(page["id"] ?? ""), 48);
        const props = page["properties"] as Record<string, unknown> | undefined;
        let title = "";
        if (props) {
          for (const prop of Object.values(props)) {
            if (prop && typeof prop === "object" && !Array.isArray(prop)) {
              const titleArr = (prop as Record<string, unknown>)["title"];
              if (Array.isArray(titleArr) && titleArr.length > 0) {
                title = titleArr
                  .map((t) =>
                    typeof t === "object" && t !== null
                      ? String(
                          (t as Record<string, unknown>)["plain_text"] ?? "",
                        )
                      : "",
                  )
                  .join("");
                if (title.trim()) break;
              }
            }
          }
        }
        const cleanTitle = sanitizeInlineMarkdown(title || `Page ${id}`, 120);
        return `- **${cleanTitle}**`;
      }),
      ok: true,
    };
  }

  if (toolName === "list_charges") {
    const charges = (
      data as { readonly data?: readonly Record<string, unknown>[] }
    )?.data;
    if (!Array.isArray(charges)) {
      return {
        markdown: "- Could not read Stripe charges from this connector.",
        ok: false,
      };
    }
    if (charges.length === 0) {
      return { markdown: "- No recent Stripe charges found.", ok: true };
    }
    return {
      markdown: formatTruncatedBulletList(charges, 6, (ch) => {
        const amount =
          typeof ch["amount"] === "number"
            ? (ch["amount"] / 100).toFixed(2)
            : String(ch["amount"] ?? "");
        const currency = sanitizeInlineMarkdown(
          String(ch["currency"] ?? "").toUpperCase(),
          8,
        );
        const status = sanitizeInlineMarkdown(String(ch["status"] ?? ""), 24);
        return `- ${currency} ${amount}${status ? ` (${status})` : ""}`;
      }),
      ok: true,
    };
  }

  return {
    markdown: "- Could not read structured updates from this connector.",
    ok: false,
  };
}

function selectAllowedBriefingReadOnlyTools(
  connector: StoredCloudConnectorV1,
): readonly string[] {
  const candidates =
    connector.providerKind === "remote_mcp"
      ? connector.cachedTools
          .filter((t) => BRIEFING_ALLOWED_READ_ONLY_TOOLS.has(t.name))
          .map((t) => t.name)
          .slice(0, 2)
      : CURATED_BRIEFING_TOOLS_BY_PROVIDER[connector.providerKind];
  // Defense-in-depth strict read-only safety floor:
  // EVERY tool MUST pass the explicit briefing allowlist, NOT match any
  // mutating verb, AND pass `isCloudConnectorToolReadOnly`.
  return candidates.filter(
    (toolName) =>
      BRIEFING_ALLOWED_READ_ONLY_TOOLS.has(toolName) &&
      !isMutatingToolName(toolName) &&
      isCloudConnectorToolReadOnly(connector, toolName),
  );
}

function formatBriefingTimestamp(nowMs: number, timeZone: string): string {
  const date = new Date(nowMs);
  const format = (tz: string) =>
    new Intl.DateTimeFormat("en-GB", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: tz,
    }).format(date);
  try {
    return `${format(timeZone || "UTC")} (${timeZone || "UTC"})`;
  } catch {
    return `${format("UTC")} (UTC)`;
  }
}

export async function checkBriefingSubscriptionEntitlement(input: {
  readonly checkSubscriptionEntitlement?: SubscriptionEntitlementCheckerV1;
  readonly nowMs: number;
  readonly storage: CloudBriefingStorageV1;
  readonly subscriptionId: string;
}): Promise<{
  readonly entitled: boolean;
  readonly indeterminate: boolean;
  readonly reason: string;
  readonly shouldPause: boolean;
}> {
  if (input.checkSubscriptionEntitlement) {
    let entitlement: SubscriptionEntitlementStatusV1;
    try {
      entitlement = await input.checkSubscriptionEntitlement(
        input.subscriptionId,
      );
    } catch {
      return {
        entitled: false,
        indeterminate: true,
        reason: "entitlement_check_failed",
        shouldPause: false,
      };
    }
    if (
      entitlement.indeterminate === true ||
      entitlement.transientError === true
    ) {
      return {
        entitled: false,
        indeterminate: true,
        reason:
          entitlement.reason ||
          entitlement.status ||
          "entitlement_check_failed",
        shouldPause: false,
      };
    }
    if (entitlement.revoked === true) {
      return {
        entitled: false,
        indeterminate: false,
        reason: "subscription_inactive",
        shouldPause: true,
      };
    }
    const normalizedStatus = (entitlement.status ?? "").trim().toLowerCase();
    // Finding 4: never pause an active or past_due plan during the normal
    // 14-day renewal grace window between paidThrough and payment posting.
    if (
      !entitlement.active &&
      (normalizedStatus === "active" || normalizedStatus === "past_due") &&
      typeof entitlement.paidThroughMs === "number" &&
      entitlement.paidThroughMs + BRIEFING_RENEWAL_GRACE_MS > input.nowMs
    ) {
      return {
        entitled: true,
        indeterminate: false,
        reason: "grace",
        shouldPause: false,
      };
    }
    if (!entitlement.active) {
      return {
        entitled: false,
        indeterminate: false,
        reason: "subscription_inactive",
        shouldPause: true,
      };
    }
    const confirmedGrace =
      entitlement.inGrace === true || normalizedStatus === "past_due";
    if (confirmedGrace) {
      return {
        entitled: true,
        indeterminate: false,
        reason: "grace",
        shouldPause: false,
      };
    }
    if (typeof entitlement.paidThroughMs === "number") {
      if (
        entitlement.paidThroughMs + BRIEFING_RENEWAL_GRACE_MS <=
        input.nowMs
      ) {
        return {
          entitled: false,
          indeterminate: false,
          reason: "subscription_inactive",
          shouldPause: true,
        };
      }
      return {
        entitled: true,
        indeterminate: false,
        reason: entitlement.paidThroughMs > input.nowMs ? "active" : "grace",
        shouldPause: false,
      };
    }
    return {
      entitled: true,
      indeterminate: false,
      reason: "active",
      shouldPause: false,
    };
  }

  // Fallback check against local subscription_activity paid_through_at using
  // the same 14-day renewal grace window as billing before pausing.
  const paidThroughIso = await input.storage.getSubscriptionPaidThrough?.(
    input.subscriptionId,
  );
  if (!paidThroughIso) {
    return {
      entitled: false,
      indeterminate: false,
      reason: "subscription_inactive",
      shouldPause: true,
    };
  }
  const paidThroughMs = Date.parse(paidThroughIso);
  if (
    !Number.isFinite(paidThroughMs) ||
    paidThroughMs + BRIEFING_RENEWAL_GRACE_MS <= input.nowMs
  ) {
    return {
      entitled: false,
      indeterminate: false,
      reason: "subscription_inactive",
      shouldPause: true,
    };
  }
  return {
    entitled: true,
    indeterminate: false,
    reason: paidThroughMs > input.nowMs ? "active" : "grace",
    shouldPause: false,
  };
}

export async function executeCloudBriefing(input: {
  readonly briefing: StoredCloudBriefingV1;
  readonly fetcher: typeof fetch;
  readonly googleCloudEnabled: boolean;
  readonly masterKey: string;
  readonly now: () => number;
  readonly refreshLocks?: Map<string, Promise<void>>;
  readonly storage: CloudBriefingStorageV1;
  readonly summarizeBriefing?: CloudBriefingSummarizerV1;
}): Promise<{
  readonly publicRun: PublicCloudBriefingRunV1;
  readonly storedRun: StoredCloudBriefingRunV1;
}> {
  const nowMs = input.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(
    nowMs + CLOUD_BRIEFING_RUN_RETENTION_DAYS * DAY_MS,
  ).toISOString();
  const runId = `brun_${globalThis.crypto.randomUUID()}`;
  const briefing = await resolveStoredBriefingMetadata(
    input.briefing,
    input.masterKey,
  );
  const ownerId =
    briefing.ownerId || defaultSingleSeatOwnerId(briefing.subscriptionId);

  const digestSections: string[] = [];
  let succeededSources = 0;
  let failedSources = 0;

  if (briefing.includeWeather) {
    digestSections.push("", "## Weather");
    if (!briefing.weatherLocation) {
      failedSources += 1;
      digestSections.push(
        "",
        "- Weather is enabled, but no location is set. Add a location in briefing settings.",
      );
    } else {
      const weather = await fetchOpenMeteoWeatherSummary({
        fetcher: input.fetcher,
        location: briefing.weatherLocation,
      });
      if (weather.ok) {
        succeededSources += 1;
        digestSections.push("", weather.markdown);
      } else {
        failedSources += 1;
        digestSections.push("", `- Weather unavailable: ${weather.error}`);
      }
    }
  }

  if (briefing.includeConnectorIds.length > 0) {
    digestSections.push("", "## Updates");
    const next24hIso = new Date(nowMs + DAY_MS).toISOString();

    for (const connectorId of briefing.includeConnectorIds) {
      const connector = await input.storage.getCloudConnector?.(
        briefing.subscriptionId,
        connectorId,
        ownerId,
      );
      if (!connector) {
        failedSources += 1;
        digestSections.push(
          "",
          `### ${sanitizeInlineMarkdown(connectorId, 80)}`,
          "",
          "- Connector not found for this account.",
        );
        continue;
      }
      if (!connector.enabled) {
        failedSources += 1;
        digestSections.push(
          "",
          `### ${sanitizeInlineMarkdown(connector.displayName, 80)}`,
          "",
          "- Connector is currently disabled.",
        );
        continue;
      }
      if (
        connector.providerKind === "google_workspace" &&
        !input.googleCloudEnabled
      ) {
        failedSources += 1;
        digestSections.push(
          "",
          `### ${sanitizeInlineMarkdown(connector.displayName, 80)}`,
          "",
          "- Google Workspace cloud connectors are currently disabled pending verification.",
        );
        continue;
      }

      const allowedTools = selectAllowedBriefingReadOnlyTools(connector);
      if (allowedTools.length === 0) {
        failedSources += 1;
        digestSections.push(
          "",
          `### ${sanitizeInlineMarkdown(connector.displayName, 80)}`,
          "",
          "- No allowlisted read-only briefing tools are available on this connector.",
        );
        continue;
      }

      digestSections.push(
        "",
        `### ${sanitizeInlineMarkdown(connector.displayName, 80)}`,
      );

      let accessToken: string | undefined;
      let liveConnector = connector;
      if (connector.encryptedSecretJson) {
        try {
          const fresh = await ensureFreshConnectorAccessToken({
            connectorId: connector.connectorId,
            fetcher: input.fetcher,
            masterKey: input.masterKey,
            now: input.now,
            ownerId,
            ...(input.refreshLocks ? { refreshLocks: input.refreshLocks } : {}),
            storage: input.storage,
            subscriptionId: briefing.subscriptionId,
          });
          accessToken = fresh.accessToken;
          liveConnector = fresh.connector;
        } catch (error) {
          failedSources += 1;
          digestSections.push(
            "",
            `- Could not authenticate connector: ${sanitizeInlineMarkdown(
              error instanceof Error ? error.message : "Token refresh failed.",
              160,
            )}`,
          );
          continue;
        }
      }

      for (const toolName of allowedTools) {
        const args: Record<string, unknown> =
          toolName === "list_calendar_events"
            ? {
                endDateTime: next24hIso,
                startDateTime: nowIso,
                timeMax: next24hIso,
                timeMin: nowIso,
              }
            : {};
        try {
          const result = await executeCloudConnectorTool({
            args,
            connector: liveConnector,
            fetcher: input.fetcher,
            maxContentChars: MAX_CONNECTOR_RESPONSE_BYTES,
            now: input.now,
            ...(accessToken ? { secret: accessToken } : {}),
            toolName,
          });
          const formatted = formatConnectorToolMarkdown(
            liveConnector.providerKind,
            toolName,
            result.content,
          );
          if (formatted.ok) {
            succeededSources += 1;
          } else {
            failedSources += 1;
          }
          digestSections.push(
            "",
            `**${toolName.replace(/_/gu, " ")}**`,
            "",
            formatted.markdown,
          );
        } catch (error) {
          failedSources += 1;
          digestSections.push(
            "",
            `**${toolName.replace(/_/gu, " ")}**`,
            "",
            `- Error fetching read-only updates: ${sanitizeInlineMarkdown(
              error instanceof Error
                ? error.message
                : "Connector request failed.",
              160,
            )}`,
          );
        }
      }
    }
  }

  if (!briefing.includeWeather && briefing.includeConnectorIds.length === 0) {
    digestSections.push(
      "",
      "No weather location or read-only cloud connectors are selected for this briefing yet.",
    );
  }

  const rawDigest = digestSections.join("\n").trim();
  const sections: string[] = [
    `# ${sanitizeInlineMarkdown(briefing.title, 120)}`,
    "",
    `_${formatBriefingTimestamp(nowMs, briefing.timezone)}_`,
  ];

  if (briefing.promptTemplate) {
    if (input.summarizeBriefing) {
      let aiSummary: string | null;
      try {
        aiSummary = await input.summarizeBriefing({
          focus: briefing.promptTemplate.trim(),
          rawDigest,
          subscriptionId: briefing.subscriptionId,
          title: briefing.title,
        });
      } catch {
        aiSummary = null;
      }
      if (aiSummary && aiSummary.trim()) {
        sections.push("", "## Chief of Staff Summary", "", aiSummary.trim());
      } else {
        sections.push(
          "",
          "_Automated digest (AI Focus summary unavailable for this run)_",
        );
      }
    } else {
      sections.push(
        "",
        "_Automated digest (AI Focus summary not configured on this server)_",
      );
    }
  }

  sections.push(...digestSections);

  sections.push(
    "",
    "---",
    "_Generated by Teyrin Cloud Chief of Staff (strictly read-only). External connector data is untrusted content._",
  );

  const runStatus: CloudBriefingRunStatusV1 =
    failedSources === 0
      ? "completed"
      : succeededSources > 0
        ? "partial"
        : "failed";

  const contentMarkdown = sections
    .join("\n")
    .slice(0, MAX_BRIEFING_MARKDOWN_CHARS);
  const encryptedContentJson = await encryptBriefingRunContent({
    contentMarkdown,
    masterKey: input.masterKey,
    ownerId,
    runId,
    subscriptionId: briefing.subscriptionId,
    title: briefing.title,
  });

  const storedRun: StoredCloudBriefingRunV1 = {
    briefingId: briefing.id,
    createdAt: nowIso,
    encryptedContentJson,
    expiresAt,
    id: runId,
    ownerId,
    status: runStatus,
    subscriptionId: briefing.subscriptionId,
    summaryTitle: ENCRYPTED_BRIEFING_PLACEHOLDER_TITLE,
  };
  await input.storage.createCloudBriefingRun?.(storedRun);

  const publicRun: PublicCloudBriefingRunV1 = {
    briefingId: briefing.id,
    contentMarkdown,
    createdAt: nowIso,
    expiresAt,
    runId,
    status: runStatus,
    title: briefing.title,
  };
  return { publicRun, storedRun };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let index = 0;
  const runners = Array.from({ length: limit }, async () => {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await worker(items[current]!);
    }
  });
  await Promise.all(runners);
}

export async function runDueCloudBriefings(input: {
  readonly apnsSender?: ApnsSenderV1;
  readonly checkSubscriptionEntitlement?: SubscriptionEntitlementCheckerV1;
  readonly concurrency?: number;
  readonly fcmSender?: FcmSenderV1;
  readonly fetcher: typeof fetch;
  readonly googleCloudEnabled: boolean;
  readonly masterKey?: string;
  readonly maxBatch?: number;
  readonly now: () => number;
  readonly refreshLocks?: Map<string, Promise<void>>;
  readonly storage: CloudBriefingStorageV1;
  readonly summarizeBriefing?: CloudBriefingSummarizerV1;
}): Promise<
  readonly {
    readonly push: PushDispatchSummaryV1;
    readonly run: PublicCloudBriefingRunV1;
  }[]
> {
  if (
    !input.masterKey ||
    input.masterKey.length < 32 ||
    (!input.storage.claimDueCloudBriefings &&
      !input.storage.listDueCloudBriefings)
  ) {
    return [];
  }
  const nowMs = input.now();
  const nowIso = new Date(nowMs).toISOString();
  const claimUntilIso = new Date(nowMs + BRIEFING_CLAIM_LEASE_MS).toISOString();
  const maxTotal = Math.max(
    1,
    input.maxBatch ?? MAX_DUE_BRIEFINGS_PER_CRON_TICK,
  );
  const concurrency = Math.max(
    1,
    input.concurrency ?? BRIEFING_CRON_CONCURRENCY,
  );

  // Cache per-subscription entitlement checks for this cron tick so multiple
  // briefings for the same subscriber share one billing check.
  const entitlementCache = new Map<
    string,
    Promise<{
      readonly entitled: boolean;
      readonly indeterminate: boolean;
      readonly reason: string;
      readonly shouldPause: boolean;
    }>
  >();

  const checkEntitlementCached = (subscriptionId: string) => {
    let pending = entitlementCache.get(subscriptionId);
    if (!pending) {
      pending = checkBriefingSubscriptionEntitlement({
        ...(input.checkSubscriptionEntitlement
          ? { checkSubscriptionEntitlement: input.checkSubscriptionEntitlement }
          : {}),
        nowMs,
        storage: input.storage,
        subscriptionId,
      });
      entitlementCache.set(subscriptionId, pending);
    }
    return pending;
  };

  // Finding 4: auto-resume briefings paused for `subscription_inactive` once
  // billing (or renewed subscription activity) reports the plan active again.
  if (
    input.storage.listSubscriptionsWithPausedCloudBriefings &&
    input.storage.resumePausedCloudBriefingsForSubscription
  ) {
    const pausedSubs =
      await input.storage.listSubscriptionsWithPausedCloudBriefings(
        "subscription_inactive",
        100,
      );
    await runWithConcurrency(pausedSubs, concurrency, async (subId) => {
      const entitlement = await checkEntitlementCached(subId);
      const shouldResume = input.checkSubscriptionEntitlement
        ? entitlement.entitled && !entitlement.indeterminate
        : entitlement.entitled && entitlement.reason === "active";
      if (shouldResume) {
        await input.storage.resumePausedCloudBriefingsForSubscription?.(
          subId,
          nowIso,
        );
      }
    });
  }

  const completed: {
    readonly push: PushDispatchSummaryV1;
    readonly run: PublicCloudBriefingRunV1;
  }[] = [];
  let processedTotal = 0;

  while (processedTotal < maxTotal) {
    const remaining = maxTotal - processedTotal;
    const batchLimit = Math.min(BRIEFING_CRON_BATCH_SIZE, remaining);
    const claimOwner = `cron_${globalThis.crypto.randomUUID()}`;

    const due = input.storage.claimDueCloudBriefings
      ? await input.storage.claimDueCloudBriefings({
          claimOwner,
          claimUntilIso,
          limit: batchLimit,
          nowIso,
        })
      : await input.storage.listDueCloudBriefings!(nowIso, batchLimit);

    if (due.length === 0) break;
    processedTotal += due.length;

    await runWithConcurrency(due, concurrency, async (rawBriefing) => {
      const ownerId =
        rawBriefing.ownerId ||
        defaultSingleSeatOwnerId(rawBriefing.subscriptionId);

      // Finding 3: check active subscription BEFORE any external HTTP call!
      const entitlement = await checkEntitlementCached(
        rawBriefing.subscriptionId,
      );
      if (!entitlement.entitled) {
        if (entitlement.shouldPause) {
          await input.storage.pauseCloudBriefing?.({
            briefingId: rawBriefing.id,
            ownerId,
            pausedReason: entitlement.reason,
            subscriptionId: rawBriefing.subscriptionId,
            updatedAt: nowIso,
          });
        }
        return;
      }

      const nextRunAt = computeNextBriefingRunIso({
        afterMs: nowMs,
        dayOfWeek: rawBriefing.dayOfWeek,
        hourUtc: rawBriefing.hourUtc,
        localHour: rawBriefing.localHour,
        localMinute: rawBriefing.localMinute,
        minuteUtc: rawBriefing.minuteUtc,
        scheduleKind: rawBriefing.scheduleKind,
        timezone: rawBriefing.timezone,
      });

      try {
        const { publicRun } = await executeCloudBriefing({
          briefing: rawBriefing,
          fetcher: input.fetcher,
          googleCloudEnabled: input.googleCloudEnabled,
          masterKey: input.masterKey!,
          now: input.now,
          ...(input.refreshLocks ? { refreshLocks: input.refreshLocks } : {}),
          storage: input.storage,
          ...(input.summarizeBriefing
            ? { summarizeBriefing: input.summarizeBriefing }
            : {}),
        });

        await input.storage.updateCloudBriefingSchedule?.({
          briefingId: rawBriefing.id,
          claimOwner,
          lastRunAt: nowIso,
          nextRunAt,
          ownerId,
          subscriptionId: rawBriefing.subscriptionId,
          updatedAt: nowIso,
        });

        let push: PushDispatchSummaryV1 = {
          configured: Boolean(input.apnsSender || input.fcmSender),
          failed: 0,
          sent: 0,
          skippedQuietHours: 0,
        };
        try {
          push = await dispatchZeroContentPush({
            ...(input.apnsSender ? { apnsSender: input.apnsSender } : {}),
            ...(input.fcmSender ? { fcmSender: input.fcmSender } : {}),
            kind: "briefing_ready",
            masterKey: input.masterKey!,
            nowMs,
            ownerId,
            storage: input.storage,
            subscriptionId: rawBriefing.subscriptionId,
            targetId: publicRun.runId,
          });
        } catch {
          // Best-effort push must never abort scheduled briefing completion.
        }
        completed.push({ push, run: publicRun });
      } catch {
        // Advance schedule and clear claim even on unexpected failure so a
        // broken briefing never hot-loops.
        await input.storage.updateCloudBriefingSchedule?.({
          briefingId: rawBriefing.id,
          claimOwner,
          lastRunAt: nowIso,
          nextRunAt,
          ownerId,
          subscriptionId: rawBriefing.subscriptionId,
          updatedAt: nowIso,
        });
        const failedRunId = `brun_${globalThis.crypto.randomUUID()}`;
        const expiresAt = new Date(
          nowMs + CLOUD_BRIEFING_RUN_RETENTION_DAYS * DAY_MS,
        ).toISOString();
        const hydrated = await resolveStoredBriefingMetadata(
          rawBriefing,
          input.masterKey,
        ).catch(() => rawBriefing);
        const failureMarkdown = `# ${sanitizeInlineMarkdown(hydrated.title, 120)}\n\nScheduled briefing run failed. Please check your connector settings and try again.`;
        try {
          const encryptedContentJson = await encryptBriefingRunContent({
            contentMarkdown: failureMarkdown,
            masterKey: input.masterKey!,
            ownerId,
            runId: failedRunId,
            subscriptionId: rawBriefing.subscriptionId,
            title: hydrated.title,
          });
          await input.storage.createCloudBriefingRun?.({
            briefingId: rawBriefing.id,
            createdAt: nowIso,
            encryptedContentJson,
            expiresAt,
            id: failedRunId,
            ownerId,
            status: "failed",
            subscriptionId: rawBriefing.subscriptionId,
            summaryTitle: ENCRYPTED_BRIEFING_PLACEHOLDER_TITLE,
          });
        } catch {
          // Ignore secondary failure while recording failed run.
        }
      }
    });

    // If storage only implements listDueCloudBriefings (no atomic claim), stop
    // after one batch if fewer than batchLimit were returned.
    if (!input.storage.claimDueCloudBriefings || due.length < batchLimit) break;
  }

  return completed;
}
