/**
 * Wave 2 Phase D — Zero-Content Push Token Registry, Quiet Hours & Dispatch.
 *
 * Security invariants:
 * 1. Zero-Content Push: APNs & FCM notifications NEVER contain message text,
 *    email snippets, memories, diffs, prompts, or secrets. Only allowlisted
 *    `kind` values mapped to fixed generic server strings plus optional opaque
 *    `targetId` are permitted; any custom `title`, `body`, or extra payload
 *    key is rejected with HTTP 400 `invalid_payload`.
 * 2. Encrypted Tokens at Rest: `pushToken` is encrypted with AES-256-GCM
 *    using an HKDF-SHA256 key derived from `CLOUD_CONNECTOR_MASTER_KEY` with
 *    AAD bound to `(subscriptionId, deviceId)`. Raw tokens are never returned
 *    by any API endpoint.
 * 3. Bounded registry: max 10 push devices per subscription (`409 limit_reached`).
 * 4. Automatic unregistered token hygiene: HTTP 410 / BadDeviceToken /
 *    Unregistered (APNs) and UNREGISTERED / NOT_FOUND (FCM) delete the stale
 *    device registration automatically.
 */

import type { ApnsEnvironmentV1, ApnsSenderV1 } from "./apns.js";
import type { FcmSenderV1 } from "./fcm.js";

export const MAX_PUSH_DEVICES_PER_SUBSCRIPTION = 10;

export type PushPlatformV1 = "android" | "ios";

export type PushNotificationKindV1 =
  "approval_needed" | "briefing_ready" | "chat_reply" | "task_finished";

export interface ZeroContentPushTemplateV1 {
  readonly body: string;
  readonly title: string;
}

export const ZERO_CONTENT_PUSH_TEMPLATES: Readonly<
  Record<PushNotificationKindV1, ZeroContentPushTemplateV1>
> = {
  approval_needed: {
    body: "Open Teyrin to review and approve.",
    title: "Approval needed in Teyrin",
  },
  briefing_ready: {
    body: "Open Teyrin to read your latest briefing.",
    title: "Your briefing is ready",
  },
  chat_reply: {
    body: "Open Teyrin to continue.",
    title: "New reply in Teyrin",
  },
  task_finished: {
    body: "Open Teyrin to view the result.",
    title: "Task finished",
  },
};

const VALID_PUSH_KINDS = new Set<string>(
  Object.keys(ZERO_CONTENT_PUSH_TEMPLATES),
);

export interface StoredPushDeviceV1 {
  readonly apnsEnvironment: ApnsEnvironmentV1;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly enabled: boolean;
  readonly ownerId: string;
  readonly platform: PushPlatformV1;
  readonly pushTokenEncrypted: string;
  readonly quietHoursEnd: number | null;
  readonly quietHoursStart: number | null;
  readonly subscriptionId: string;
  readonly timezone: string;
  readonly updatedAt: string;
}

export interface PublicPushDeviceViewV1 {
  readonly apnsEnvironment: ApnsEnvironmentV1;
  readonly deviceId: string;
  readonly enabled: boolean;
  readonly platform: PushPlatformV1;
  readonly quietHoursEnd: number | null;
  readonly quietHoursStart: number | null;
  readonly timezone: string;
  readonly updatedAt: string;
}

export interface PushDispatchSummaryV1 {
  readonly configured: boolean;
  readonly failed: number;
  readonly sent: number;
  readonly skippedQuietHours: number;
}

export interface PushDeviceStorageV1 {
  deletePushDevice?(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<boolean>;
  getPushDevice?(
    subscriptionId: string,
    deviceId: string,
    ownerId?: string,
  ): Promise<StoredPushDeviceV1 | undefined>;
  listPushDevices?(
    subscriptionId: string,
    ownerId?: string,
  ): Promise<readonly StoredPushDeviceV1[]>;
  upsertPushDevice?(record: StoredPushDeviceV1): Promise<void>;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const PUSH_HKDF_SALT = TEXT_ENCODER.encode("teyrin-push-devices-v1-salt");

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

async function derivePushDeviceAesKey(
  masterKey: string,
  aadBytes: Uint8Array<ArrayBuffer>,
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
      info: aadBytes,
      name: "HKDF",
      salt: PUSH_HKDF_SALT,
    },
    baseKey,
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

function effectiveOwnerAadSegment(
  subscriptionId: string,
  ownerId?: string,
): string {
  const clean = ownerId?.trim() ?? "";
  if (!clean || clean === `sub:${subscriptionId}`) return "";
  return `|${clean}`;
}

function buildPushAad(
  subscriptionId: string,
  deviceId: string,
  ownerId?: string,
): Uint8Array<ArrayBuffer> {
  const text = `v1|push|${subscriptionId}${effectiveOwnerAadSegment(subscriptionId, ownerId)}|${deviceId}`;
  const encoded = TEXT_ENCODER.encode(text);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

export async function encryptPushToken(input: {
  readonly deviceId: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly pushToken: string;
  readonly subscriptionId: string;
}): Promise<string> {
  const aad = buildPushAad(input.subscriptionId, input.deviceId, input.ownerId);
  const key = await derivePushDeviceAesKey(input.masterKey, aad);
  const iv = globalThis.crypto.getRandomValues(
    new Uint8Array(new ArrayBuffer(12)),
  );
  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
      tagLength: 128,
    },
    key,
    TEXT_ENCODER.encode(input.pushToken),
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

export async function decryptPushToken(input: {
  readonly deviceId: string;
  readonly encryptedPushTokenJson: string;
  readonly masterKey: string;
  readonly ownerId?: string;
  readonly subscriptionId: string;
}): Promise<string> {
  const parsed = JSON.parse(input.encryptedPushTokenJson) as {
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
    throw new Error("Unsupported encrypted push token schema.");
  }
  const aad = buildPushAad(input.subscriptionId, input.deviceId, input.ownerId);
  const key = await derivePushDeviceAesKey(input.masterKey, aad);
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
  return TEXT_DECODER.decode(plainBuffer);
}

export function isValidPushDeviceId(value: string): boolean {
  return /^[a-zA-Z0-9._:-]{1,128}$/u.test(value);
}

export function isValidPushKind(
  value: unknown,
): value is PushNotificationKindV1 {
  return typeof value === "string" && VALID_PUSH_KINDS.has(value);
}

export function toPublicPushDeviceView(
  row: StoredPushDeviceV1,
): PublicPushDeviceViewV1 {
  return {
    apnsEnvironment: row.apnsEnvironment,
    deviceId: row.deviceId,
    enabled: row.enabled,
    platform: row.platform,
    quietHoursEnd: row.quietHoursEnd,
    quietHoursStart: row.quietHoursStart,
    timezone: row.timezone,
    updatedAt: row.updatedAt,
  };
}

export interface ValidatedPushDeviceInputV1 {
  readonly apnsEnvironment: ApnsEnvironmentV1;
  readonly enabled: boolean;
  readonly platform: PushPlatformV1;
  readonly pushToken?: string;
  readonly quietHoursEnd: number | null;
  readonly quietHoursStart: number | null;
  readonly timezone: string;
}

export function validatePushDeviceUpsertInput(
  raw: unknown,
  options: { readonly existing?: StoredPushDeviceV1 },
):
  | { readonly ok: true; readonly value: ValidatedPushDeviceInputV1 }
  | {
      readonly error: "invalid_payload";
      readonly message: string;
      readonly ok: false;
    } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      error: "invalid_payload",
      message: "Push device registration body must be a JSON object.",
      ok: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const platform = obj["platform"];
  if (platform !== "ios" && platform !== "android") {
    return {
      error: "invalid_payload",
      message: "platform must be 'ios' or 'android'.",
      ok: false,
    };
  }

  let pushToken: string | undefined;
  if (obj["pushToken"] !== undefined) {
    if (typeof obj["pushToken"] !== "string") {
      return {
        error: "invalid_payload",
        message: "pushToken must be a non-empty string.",
        ok: false,
      };
    }
    const trimmed = obj["pushToken"].trim();
    if (!trimmed || trimmed.length > 4_096 || /[\r\n\0]/u.test(trimmed)) {
      return {
        error: "invalid_payload",
        message: "pushToken must be a valid non-empty device token.",
        ok: false,
      };
    }
    pushToken = trimmed;
  } else if (!options.existing || options.existing.platform !== platform) {
    return {
      error: "invalid_payload",
      message:
        "pushToken is required when registering a new push device or changing platform.",
      ok: false,
    };
  }

  let apnsEnvironment: ApnsEnvironmentV1 =
    options.existing?.apnsEnvironment ?? "production";
  if (obj["apnsEnvironment"] !== undefined && obj["apnsEnvironment"] !== null) {
    if (
      obj["apnsEnvironment"] !== "production" &&
      obj["apnsEnvironment"] !== "sandbox"
    ) {
      return {
        error: "invalid_payload",
        message: "apnsEnvironment must be 'production' or 'sandbox'.",
        ok: false,
      };
    }
    apnsEnvironment = obj["apnsEnvironment"];
  }

  let enabled = options.existing?.enabled ?? true;
  if (obj["enabled"] !== undefined) {
    if (typeof obj["enabled"] !== "boolean") {
      return {
        error: "invalid_payload",
        message: "enabled must be a boolean.",
        ok: false,
      };
    }
    enabled = obj["enabled"];
  }

  const parseHour = (
    field: "quietHoursEnd" | "quietHoursStart",
    fallback: number | null,
  ):
    | { readonly ok: true; readonly value: number | null }
    | { readonly message: string; readonly ok: false } => {
    const val = obj[field];
    if (val === undefined) return { ok: true, value: fallback };
    if (val === null) return { ok: true, value: null };
    if (
      typeof val !== "number" ||
      !Number.isInteger(val) ||
      val < 0 ||
      val > 23
    ) {
      return {
        message: `${field} must be an integer between 0 and 23, or null.`,
        ok: false,
      };
    }
    return { ok: true, value: val };
  };

  const qStart = parseHour(
    "quietHoursStart",
    options.existing?.quietHoursStart ?? null,
  );
  if (!qStart.ok) {
    return { error: "invalid_payload", message: qStart.message, ok: false };
  }
  const qEnd = parseHour(
    "quietHoursEnd",
    options.existing?.quietHoursEnd ?? null,
  );
  if (!qEnd.ok) {
    return { error: "invalid_payload", message: qEnd.message, ok: false };
  }

  let timezone = options.existing?.timezone ?? "UTC";
  if (obj["timezone"] !== undefined && obj["timezone"] !== null) {
    if (typeof obj["timezone"] !== "string") {
      return {
        error: "invalid_payload",
        message: "timezone must be an IANA timezone string.",
        ok: false,
      };
    }
    const trimmedTz = obj["timezone"].trim();
    if (trimmedTz.length > 80 || /[\r\n\0]/u.test(trimmedTz)) {
      return {
        error: "invalid_payload",
        message: "timezone must be a valid IANA timezone string.",
        ok: false,
      };
    }
    timezone = trimmedTz || "UTC";
  }

  return {
    ok: true,
    value: {
      apnsEnvironment,
      enabled,
      platform,
      ...(pushToken !== undefined ? { pushToken } : {}),
      quietHoursEnd: qEnd.value,
      quietHoursStart: qStart.value,
      timezone,
    },
  };
}

export function validatePushNotifyInput(raw: unknown):
  | {
      readonly kind: PushNotificationKindV1;
      readonly ok: true;
      readonly targetId?: string;
    }
  | {
      readonly error: "invalid_payload";
      readonly message: string;
      readonly ok: false;
    } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      error: "invalid_payload",
      message: "Push notification request must be a JSON object.",
      ok: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  // Strict zero-content invariant: reject custom title, body, message, text,
  // or any unexpected fields!
  for (const key of Object.keys(obj)) {
    if (key !== "kind" && key !== "targetId") {
      return {
        error: "invalid_payload",
        message: `Field '${key}' is not permitted. Zero-content push notifications only accept allowlisted 'kind' and optional opaque 'targetId'.`,
        ok: false,
      };
    }
  }
  if (!isValidPushKind(obj["kind"])) {
    return {
      error: "invalid_payload",
      message:
        "kind must be one of 'approval_needed', 'briefing_ready', 'task_finished', or 'chat_reply'.",
      ok: false,
    };
  }
  let targetId: string | undefined;
  if (obj["targetId"] !== undefined && obj["targetId"] !== null) {
    if (typeof obj["targetId"] !== "string") {
      return {
        error: "invalid_payload",
        message: "targetId must be an opaque identifier string.",
        ok: false,
      };
    }
    const trimmed = obj["targetId"].trim();
    if (!/^[a-zA-Z0-9._:-]{1,128}$/u.test(trimmed)) {
      return {
        error: "invalid_payload",
        message:
          "targetId must be an opaque identifier (1-128 safe characters, no spaces or free-form text).",
        ok: false,
      };
    }
    targetId = trimmed;
  }
  return {
    kind: obj["kind"],
    ok: true,
    ...(targetId !== undefined ? { targetId } : {}),
  };
}

export function getLocalHourInTimeZone(
  nowMs: number,
  timeZone: string,
): number {
  const date = new Date(nowMs);
  const formatHour = (tz: string): number => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone: tz,
    }).formatToParts(date);
    const hourPart = parts.find((p) => p.type === "hour")?.value ?? "0";
    const parsed = Number.parseInt(hourPart, 10);
    return Number.isFinite(parsed) ? ((parsed % 24) + 24) % 24 : 0;
  };
  try {
    return formatHour(timeZone || "UTC");
  } catch {
    return formatHour("UTC");
  }
}

export function isWithinQuietHours(
  device: Pick<
    StoredPushDeviceV1,
    "quietHoursEnd" | "quietHoursStart" | "timezone"
  >,
  nowMs: number,
): boolean {
  const start = device.quietHoursStart;
  const end = device.quietHoursEnd;
  if (start === null || end === null) return false;
  if (start === end) return false;
  const localHour = getLocalHourInTimeZone(nowMs, device.timezone);
  if (start < end) {
    return localHour >= start && localHour < end;
  }
  // Overnight wrap-around (e.g. 22:00 -> 07:00)
  return localHour >= start || localHour < end;
}

export async function dispatchZeroContentPush(input: {
  readonly apnsSender?: ApnsSenderV1;
  readonly fcmSender?: FcmSenderV1;
  readonly kind: PushNotificationKindV1;
  readonly masterKey?: string;
  readonly nowMs: number;
  readonly ownerId?: string;
  readonly storage: PushDeviceStorageV1;
  readonly subscriptionId: string;
  readonly targetId?: string;
}): Promise<PushDispatchSummaryV1> {
  const template = ZERO_CONTENT_PUSH_TEMPLATES[input.kind];
  const devices =
    (await input.storage.listPushDevices?.(
      input.subscriptionId,
      input.ownerId,
    )) ?? [];
  const enabledDevices = devices.filter((d) => d.enabled);

  const anySenderConfigured = Boolean(input.apnsSender || input.fcmSender);
  const configured =
    enabledDevices.length > 0
      ? enabledDevices.some(
          (d) =>
            (d.platform === "ios" && Boolean(input.apnsSender)) ||
            (d.platform === "android" && Boolean(input.fcmSender)),
        )
      : anySenderConfigured;

  let sent = 0;
  let skippedQuietHours = 0;
  let failed = 0;

  for (const device of enabledDevices) {
    if (isWithinQuietHours(device, input.nowMs)) {
      skippedQuietHours += 1;
      continue;
    }

    const deviceOwnerId = input.ownerId ?? device.ownerId;

    if (device.platform === "ios") {
      if (!input.apnsSender) continue;
      if (!input.masterKey || input.masterKey.length < 32) {
        failed += 1;
        continue;
      }
      let rawToken: string;
      try {
        rawToken = await decryptPushToken({
          deviceId: device.deviceId,
          encryptedPushTokenJson: device.pushTokenEncrypted,
          masterKey: input.masterKey,
          ownerId: deviceOwnerId,
          subscriptionId: input.subscriptionId,
        });
      } catch {
        failed += 1;
        continue;
      }
      const res = await input.apnsSender.send({
        deviceToken: rawToken,
        environment: device.apnsEnvironment,
        payload: {
          body: template.body,
          kind: input.kind,
          ...(input.targetId ? { targetId: input.targetId } : {}),
          title: template.title,
        },
      });
      if (res.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (res.unregistered) {
          await input.storage
            .deletePushDevice?.(
              input.subscriptionId,
              device.deviceId,
              deviceOwnerId,
            )
            .catch(() => undefined);
        }
      }
      continue;
    }

    if (device.platform === "android") {
      if (!input.fcmSender) continue;
      if (!input.masterKey || input.masterKey.length < 32) {
        failed += 1;
        continue;
      }
      let rawToken: string;
      try {
        rawToken = await decryptPushToken({
          deviceId: device.deviceId,
          encryptedPushTokenJson: device.pushTokenEncrypted,
          masterKey: input.masterKey,
          ownerId: deviceOwnerId,
          subscriptionId: input.subscriptionId,
        });
      } catch {
        failed += 1;
        continue;
      }
      const res = await input.fcmSender.send({
        deviceToken: rawToken,
        payload: {
          body: template.body,
          kind: input.kind,
          ...(input.targetId ? { targetId: input.targetId } : {}),
          title: template.title,
        },
      });
      if (res.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (res.unregistered) {
          await input.storage
            .deletePushDevice?.(
              input.subscriptionId,
              device.deviceId,
              deviceOwnerId,
            )
            .catch(() => undefined);
        }
      }
    }
  }

  return {
    configured,
    failed,
    sent,
    skippedQuietHours,
  };
}
